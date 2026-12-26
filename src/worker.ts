import { DurableObject } from "cloudflare:workers";

interface Env { BOT: DurableObjectNamespace<Bot>; TELEGRAM_BOT_TOKEN?: string }
type View = { state: "no-token" | "bad-token" | "telegram-down" } | { state: "ready"; link: string } | { state: "running" };

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const random = () => hex(crypto.getRandomValues(new Uint8Array(24)));
const sha = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

export class Bot extends DurableObject<Env> {
  private async telegram(method: string, body: object): Promise<{ ok: boolean; status: number; result?: { username?: string } }> {
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.env.TELEGRAM_BOT_TOKEN!.trim()}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json()) as { ok: boolean; result?: { username?: string } };
      return { ok: json.ok, status: res.status, result: json.result };
    } catch {
      return { ok: false, status: 0 }; // never log the error: it can contain the address, and so the token
    }
  }

  async open(origin: string): Promise<View> {
    const token = this.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) return { state: "no-token" };
    const store = this.ctx.storage;
    const setup = await sha(`${token}|${origin}`);
    if ((await store.get("setup")) !== setup) {
      const me = await this.telegram("getMe", {});
      if (!me.ok) return { state: me.status === 401 || me.status === 404 ? "bad-token" : "telegram-down" };
      const secret = (await store.get<string>("secret")) ?? random();
      await store.put("secret", secret);
      const hook = await this.telegram("setWebhook", { url: `${origin}/telegram`, secret_token: secret, allowed_updates: ["message"] });
      if (!hook.ok) return { state: "telegram-down" };
      await store.put({ setup, username: me.result!.username });
    }
    if (await store.get("owner")) return { state: "running" };
    let code = await store.get<string>("code");
    if (!code) await store.put("code", (code = random()));
    return { state: "ready", link: `https://t.me/${await store.get<string>("username")}?start=${code}` };
  }

  /** Returns false when the request didn't come from Telegram. */
  async update(secret: string | null, body: string): Promise<boolean> {
    const mine = await this.ctx.storage.get<string>("secret");
    if (!mine || !secret || (await sha(secret)) !== (await sha(mine))) return false;
    let msg: { text?: string; chat?: { id: number; type: string }; from?: { id: number } } | undefined;
    try { msg = JSON.parse(body).message; } catch { return true; }
    if (!msg?.from || msg.chat?.type !== "private") return true;
    const code = await this.ctx.storage.get<string>("code");
    let text = "Hello";
    if (code && msg.text === `/start ${code}`) {
      await this.ctx.storage.put("owner", msg.from.id);
      await this.ctx.storage.delete("code");
      text = "Hello! The setup worked. You're the owner of this bot.";
    }
    await this.telegram("sendMessage", { chat_id: msg.chat.id, text });
    return true;
  }

  async tick() { await this.ctx.storage.put("lastTick", Date.now()); }
}

const TEXT: Record<Exclude<View["state"], "ready">, [string, string]> = {
  "no-token": ["The bot token is missing", "In Cloudflare, open this Worker, then Settings, then Variables and Secrets. Add a secret named TELEGRAM_BOT_TOKEN with the token from @BotFather, then reload this page."],
  "bad-token": ["Telegram didn't accept the token", "Copy the token from @BotFather again. In Cloudflare, open this Worker, then Settings, then Variables and Secrets. Replace TELEGRAM_BOT_TOKEN, then reload this page."],
  "telegram-down": ["Telegram didn't answer", "Nothing is wrong with your setup. Wait a minute and reload this page."],
  running: ["Your bot is running", "You can close this page."],
};

function page(v: View): string {
  const [title, body] = v.state === "ready"
    ? ["Almost done", `Tap the button, then tap Start in Telegram.</p><p><a class="b" href="${v.link}">Open my bot</a>`]
    : TEXT[v.state];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:18px/1.5 system-ui;max-width:28rem;margin:auto;padding:2rem 1.25rem}.b{display:block;background:#1769aa;color:#fff;text-align:center;padding:1rem;border-radius:.75rem;font-weight:600;text-decoration:none}</style>
<h1>${title}</h1><p>${body}</p></html>`;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const bot = env.BOT.get(env.BOT.idFromName("main"), { locationHint: "eeur" });
    if (req.method === "POST" && url.pathname === "/telegram") {
      const ok = await bot.update(req.headers.get("X-Telegram-Bot-Api-Secret-Token"), await req.text());
      return new Response(null, { status: ok ? 200 : 403 });
    }
    if (req.method !== "GET" || url.pathname !== "/") return new Response("Not found", { status: 404 });
    return new Response(page(await bot.open(url.origin)), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" },
    });
  },
  async scheduled(_e, env) {
    await env.BOT.get(env.BOT.idFromName("main"), { locationHint: "eeur" }).tick();
  },
} satisfies ExportedHandler<Env>;
