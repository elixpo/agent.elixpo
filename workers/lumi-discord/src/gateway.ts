/**
 * Live Discord Gateway connections, one Durable Object instance per bot, all of the same class.
 *
 * Each instance holds one Gateway WebSocket. The Worker gets an instance with
 * `GATEWAY.idFromName(<bot>)` and calls `/ensure?bot=<bot>`; the instance saves its bot name the first
 * time and reads it back after a restart, since a Durable Object doesn't know its own name. An instance
 * that has never been told keeps the name "lumi", so Lumi's existing instance carries on as before.
 * A cron trigger pokes every enabled instance each minute, so a dropped or evicted connection comes
 * back within a minute. After a drop an instance resumes its old session instead of logging in again,
 * which keeps it far below Discord's 1000 logins a day.
 *
 * The bots (see BOTS below):
 * - "lumi": Elixpo's own bot. MESSAGE_CREATE goes to chat.ts, which ignores every message not meant for Lumi.
 * - "crumb": the public Crumb bot (elixpo/crumb.elixpo#572). It doesn't think here: it hands MESSAGE_CREATE,
 *   GUILD_CREATE, GUILD_DELETE and READY to the crumb-discord Worker over the CRUMB_BOT service binding,
 *   without waiting for it. A slow or failing Crumb Worker is recorded as the instance's last error and
 *   never touches either connection. Without both CRUMB_DISCORD_BOT_TOKEN and CRUMB_BOT it stays off.
 */

import { onMessage } from "./chat.ts";
import type { Env, GatewayEvent, Json } from "./env.ts";

const GATEWAY = "https://gateway.discord.gg";
// GUILDS (threads and channels), GUILD_MESSAGES, MESSAGE_CONTENT (privileged: turn it on in the Developer Portal).
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);
// The Crumb bot also gets DMs: GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES, MESSAGE_CONTENT.
export const CRUMB_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
// The events the Crumb bot passes on, and how long one hand-off may take before it is given up.
export const CRUMB_EVENTS = new Set(["READY", "MESSAGE_CREATE", "GUILD_CREATE", "GUILD_DELETE"]);
export const FORWARD_TIMEOUT_MS = 10_000;

interface Bot {
  intents: number;
  /** Identify properties browser and device. */
  agent: string;
  token(env: Env): string | undefined;
  /** False: the instance stays off (no connection, no errors). */
  enabled(env: Env): boolean;
  /** A dispatch event (op 0) after the gateway's own bookkeeping. Must not throw for the connection's sake. */
  event(gw: LumiGateway, t: string, d: Json): Promise<void> | void;
}

export const BOTS = {
  lumi: {
    intents: INTENTS,
    agent: "lumi",
    token: (env) => env.DISCORD_BOT_TOKEN,
    enabled: (env) => Boolean(env.DISCORD_BOT_TOKEN),
    event: (gw, t, d) => (t === "MESSAGE_CREATE" ? gw.handle(gw.env, d, gw.me) : undefined),
  },
  crumb: {
    intents: CRUMB_INTENTS,
    agent: "crumb",
    token: (env) => env.CRUMB_DISCORD_BOT_TOKEN,
    enabled: (env) => Boolean(env.CRUMB_DISCORD_BOT_TOKEN && env.CRUMB_BOT),
    event: (gw, t, d) => {
      // READY carries the session id, which stays here: the Crumb Worker only learns the bot's user id.
      if (CRUMB_EVENTS.has(t)) gw.forward(t, t === "READY" ? { user_id: gw.me } : d);
    },
  },
} satisfies Record<string, Bot>;

export type BotName = keyof typeof BOTS;
export const BOT_NAMES = Object.keys(BOTS) as BotName[];
const isBot = (name: unknown): name is BotName => typeof name === "string" && Object.hasOwn(BOTS, name);

/** The bots the cron should keep connected. */
export function enabledBots(env: Env): BotName[] {
  return BOT_NAMES.filter((name) => BOTS[name].enabled(env));
}

interface Storage {
  get(key: string): Promise<any>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(when: number): Promise<void>;
}

export class LumiGateway {
  state: { storage: Storage };
  env: Env;
  ws: WebSocket | null = null;
  interval = 41_250;
  acked = true;
  seq: number | null = null;
  me = "";
  /** Which bot this instance is; read from storage (or the first /ensure) by bot(). */
  name: BotName | null = null;
  /** Lumi's chat handler (replaceable in tests). */
  handle: (env: Env, msg: Json, me: string) => Promise<void> = onMessage;
  /** The latest hand-off to the Crumb Worker, so tests can wait for it. The gateway never does. */
  forwarding: Promise<void> = Promise.resolve();

  constructor(state: { storage: Storage }, env: Env) {
    this.state = state;
    this.env = env;
  }

  /**
   * Which bot this instance runs. Saved on the first request that names it, and never changed after that.
   * An instance that was never told is "lumi": that is Lumi's instance from before there were several bots.
   */
  async bot(named?: string | null): Promise<BotName> {
    if (this.name) return this.name;
    const stored = await this.state.storage.get("bot");
    if (isBot(stored)) {
      this.name = stored;
    } else if (isBot(named)) {
      this.name = named;
      await this.state.storage.put("bot", named);
    } else {
      this.name = "lumi";
    }
    return this.name;
  }

  async config(): Promise<Bot> {
    return BOTS[await this.bot()];
  }

  /** The cron (and anyone curious) calls this with ?bot=<name>; it connects if needed and reports the state. */
  async fetch(request: Request): Promise<Response> {
    const name = await this.bot(new URL(request.url).searchParams.get("bot"));
    try {
      await this.ensure();
    } catch (err) {
      await this.state.storage.put("error", `${new Date().toISOString()} ${(err as Error).message}`);
    }
    if (!BOTS[name].enabled(this.env)) return new Response(`${name}: off`);
    const error = (await this.state.storage.get("error")) as string | undefined;
    const ready = this.me ? `, logged in as ${this.me}` : "";
    const lastError = error ? `; last error: ${error}` : "";
    return new Response(this.ws ? `${name}: connected${ready}${name === "crumb" ? lastError : ""}` : `${name}: not connected${lastError}`);
  }

  /** Heartbeats run on alarms, which also bring a dead connection back. */
  async alarm(): Promise<void> {
    if (!(await this.config()).enabled(this.env)) { // the bot was switched off: let the connection go
      this.drop();
      return;
    }
    if (!this.ws) {
      await this.ensure();
      return;
    }
    if (!this.acked) { // Discord stopped answering: drop the zombie connection and resume
      this.drop();
      await this.ensure();
      return;
    }
    this.acked = false;
    this.send({ op: 1, d: this.seq });
    await this.state.storage.setAlarm(Date.now() + this.interval);
  }

  send(payload: Json): void {
    try {
      this.ws?.send(JSON.stringify(payload));
    } catch {
      // a closed socket is handled by the close event
    }
  }

  drop(): void {
    try {
      this.ws?.close(4000, "reconnect");
    } catch {
      // already closed
    }
    this.ws = null;
  }

  /**
   * Hands one event to the Crumb Worker without holding up the gateway. A failure or a timeout is saved
   * as the last error and goes no further.
   */
  forward(t: string, d: Json): Promise<void> {
    const target = this.env.CRUMB_BOT;
    if (!target) return this.forwarding;
    const event: GatewayEvent = { bot: "crumb", t, d, me: this.me };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${FORWARD_TIMEOUT_MS} ms`)), FORWARD_TIMEOUT_MS);
    });
    const call = Promise.resolve().then(() => target.dispatch(event));
    this.forwarding = Promise.race([call, timeout])
      .then(
        () => undefined,
        (err) => this.state.storage
          .put("error", `${new Date().toISOString()} forwarding ${t} to crumb-discord failed: ${(err as Error)?.message || err}`)
          .catch(() => undefined),
      )
      .finally(() => clearTimeout(timer));
    return this.forwarding;
  }

  async ensure(): Promise<void> {
    const bot = await this.config();
    if (this.ws || !bot.enabled(this.env)) return;
    const resume = (await this.state.storage.get("resume")) as string | undefined;
    this.seq = ((await this.state.storage.get("seq")) as number | undefined) ?? null;
    this.me = ((await this.state.storage.get("me")) as string | undefined) || this.me;
    const base = resume ? resume.replace(/^wss:/, "https:") : GATEWAY;
    const res = await fetch(`${base}/?v=10&encoding=json`, { headers: { Upgrade: "websocket" } });
    const ws = (res as Response & { webSocket?: WebSocket }).webSocket;
    if (!ws) throw new Error(`the Gateway answered ${res.status}`);
    (ws as WebSocket & { accept(): void }).accept();
    this.ws = ws;
    ws.addEventListener("message", (event: MessageEvent) => {
      this.frame(String(event.data)).catch(() => undefined);
    });
    const lost = (event?: Event) => {
      if (this.ws === ws) this.ws = null;
      const code = (event as CloseEvent | undefined)?.code;
      if (code) {
        // 4004: bad token, 4013/4014: intents not allowed (turn on Message Content Intent).
        this.state.storage.put("error", `${new Date().toISOString()} closed ${code} ${(event as CloseEvent).reason || ""}`.trim()).catch(() => undefined);
      }
      this.state.storage.setAlarm(Date.now() + 5_000).catch(() => undefined);
    };
    ws.addEventListener("close", lost);
    ws.addEventListener("error", () => lost());
  }

  async frame(raw: string): Promise<void> {
    const p = JSON.parse(raw) as Json;
    if (typeof p.s === "number") {
      this.seq = p.s;
      await this.state.storage.put("seq", p.s);
    }
    switch (p.op) {
      case 10: { // HELLO: log in (or resume), then start heartbeats
        this.interval = p.d.heartbeat_interval;
        this.acked = true;
        const bot = await this.config();
        const token = bot.token(this.env);
        const session = (await this.state.storage.get("session")) as string | undefined;
        if (session && this.seq !== null) {
          this.send({ op: 6, d: { token, session_id: session, seq: this.seq } });
        } else {
          this.send({ op: 2, d: { token, intents: bot.intents, properties: { os: "cloudflare", browser: bot.agent, device: bot.agent } } });
        }
        await this.state.storage.setAlarm(Date.now() + Math.floor(this.interval * Math.random()));
        return;
      }
      case 11: // HEARTBEAT ACK
        this.acked = true;
        return;
      case 1: // Discord asks for a heartbeat now
        this.send({ op: 1, d: this.seq });
        return;
      case 7: // RECONNECT: resume on a new connection
        this.drop();
        await this.ensure();
        return;
      case 9: // INVALID SESSION: resume if Discord allows it, otherwise log in again
        if (!p.d) {
          await this.state.storage.delete("session");
          await this.state.storage.delete("resume");
          await this.state.storage.delete("seq");
          this.seq = null;
        }
        this.drop();
        await this.state.storage.setAlarm(Date.now() + 2_000);
        return;
      case 0:
        if (p.t === "READY") {
          this.me = String(p.d.user?.id || "");
          await this.state.storage.put("me", this.me);
          await this.state.storage.put("session", p.d.session_id);
          await this.state.storage.put("resume", p.d.resume_gateway_url);
        }
        await (await this.config()).event(this, String(p.t), p.d);
        return;
    }
  }
}
