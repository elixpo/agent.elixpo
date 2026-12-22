// Lumi in normal chat (mentions and replies) and the Gateway connection, with fetch and the socket faked.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { forLumi, onMessage, requestText } from "../src/chat.ts";
import { CRUMB_INTENTS, FORWARD_TIMEOUT_MS, INTENTS, LumiGateway, enabledBots } from "../src/gateway.ts";
import worker, { gatewayStatus } from "../src/index.ts";
import { tierFromRoles } from "../src/github.ts";

const ME = "900";
const ENV = {
  DISCORD_PUBLIC_KEY: "",
  GITHUB_ORG: "elixpo",
  STATUS_FEED: "https://status.test/feed.json",
  GSOC_SITE: "https://gsoc.test",
  POLLINATIONS_KEY: "pk",
  DISCORD_BOT_TOKEN: "bt",
  STAFF_ROLE_IDS: "222",
  ADMIN_ROLE_IDS: "111",
};

const message = (over: object = {}) => ({
  id: "m1", channel_id: "c1", guild_id: "g", content: `<@${ME}> who mentors crumb?`,
  author: { id: "42", username: "ada" }, member: { roles: [] }, mentions: [{ id: ME }], ...over,
});

interface Call { url: string; method: string; body: any }

/** channelType is what GET /channels/<id> answers; the model answers `model`. */
function mockNetwork(channelType: number, model: unknown = { reply: "Ayushman and Vivek, bamboo sprout.", actions: [] }) {
  const calls: Call[] = [];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.url.includes("pollinations")) return Response.json({ choices: [{ message: { content: JSON.stringify(model) } }] });
    if (call.url.includes("/messages?limit=")) {
      return Response.json([
        { id: "m1", content: "this one is skipped", author: { id: "42" } },
        { id: "m0", content: "Crumb is the Rust terminal.", author: { id: ME, bot: true } },
      ]);
    }
    if (call.url.startsWith("https://api.github.com")) {
      return Response.json({ number: 7, html_url: "https://github.com/elixpo/crumb.elixpo/issues/7" }, { status: 201 });
    }
    if (call.url.endsWith("/threads")) return Response.json({ id: "555" });
    if (call.url.endsWith("/typing")) return new Response(null, { status: 204 });
    if (call.method === "GET" && /\/channels\/\w+$/.test(call.url)) return Response.json({ id: "c1", type: channelType });
    return Response.json({ id: "x" });
  });
  return calls;
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.startsWith("https://discord.com") && !c.url.endsWith("/typing"));

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

describe("who the message is for", () => {
  test("a mention or a reply to Lumi, from a person in a server", () => {
    assert.equal(forLumi(message(), ME), true);
    assert.equal(forLumi(message({ mentions: [], referenced_message: { author: { id: ME } } }), ME), true);
  });
  test("everything else is ignored", () => {
    assert.equal(forLumi(message({ mentions: [] }), ME), false);
    assert.equal(forLumi(message({ author: { id: "7", bot: true } }), ME), false);
    assert.equal(forLumi(message({ guild_id: undefined }), ME), false);
    assert.equal(forLumi(message({ webhook_id: "w" }), ME), false);
  });
  test("the mention is taken out of the request", () => {
    assert.equal(requestText(message(), ME), "who mentors crumb?");
  });
  test("roles decide the tier", () => {
    assert.equal(tierFromRoles(["111"], ENV), "admin");
    assert.equal(tierFromRoles(["222"], ENV), "mentor");
    assert.equal(tierFromRoles(["333"], ENV), "member");
    assert.equal(tierFromRoles(undefined, ENV), "member");
  });
});

describe("onMessage", () => {
  test("a mention in a channel opens a thread on that message and answers there", async () => {
    const calls = mockNetwork(0);
    await onMessage(ENV as never, message(), ME);
    const [made, answer] = posts(calls);
    assert.equal(made.url, "https://discord.com/api/v10/channels/c1/messages/m1/threads");
    assert.equal(answer.url, "https://discord.com/api/v10/channels/555/messages");
    assert.equal(answer.body.content, "Ayushman and Vivek, bamboo sprout.");
    assert.equal(answer.body.message_reference, undefined);
    assert.ok(calls.some((c) => c.url.endsWith("/channels/555/typing")));
  });

  test("a reply in a thread follows the conversation and replies to the message", async () => {
    const calls = mockNetwork(11, { reply: "Vivek is the backup.", actions: [] });
    await onMessage(ENV as never, message({ content: "and the backup?", mentions: [], referenced_message: { author: { id: ME } } }), ME);
    const prompt = calls.find((c) => c.url.includes("pollinations"))!.body.messages[1].content;
    assert.match(prompt, /Lumi: Crumb is the Rust terminal\./);
    assert.doesNotMatch(prompt, /this one is skipped/);
    assert.match(prompt, /New request:\nand the backup\?/);
    const [answer] = posts(calls);
    assert.equal(answer.url, "https://discord.com/api/v10/channels/c1/messages");
    assert.deepEqual(answer.body.message_reference, { message_id: "m1", fail_if_not_exists: false });
    assert.ok(!calls.some((c) => c.url.endsWith("/threads")));
  });

  test("planned changes run at once, and what happened is in her reply", async () => {
    const calls = mockNetwork(11, { reply: "Opening it.", actions: [{ tool: "open_issue", repo: "crumb.elixpo", title: "Crash", body: "It crashes." }] });
    await onMessage({ ...ENV, GITHUB_WRITE_TOKEN: "gw" } as never, message(), ME);
    assert.ok(calls.some((c) => c.method === "POST" && c.url === "https://api.github.com/repos/elixpo/crumb.elixpo/issues"));
    const answers = posts(calls).filter((c) => c.url.endsWith("/channels/c1/messages"));
    assert.equal(answers.length, 1);
    assert.match(answers[0].body.content, /Opening it\.\n✅ \[Opened crumb\.elixpo#7: Crash\]/);
    assert.equal(answers[0].body.components, undefined);
  });

  test("a member's staff request is refused in the answer", async () => {
    const calls = mockNetwork(11, { reply: "Closing it.", actions: [{ tool: "close", repo: "crumb.elixpo", number: 3 }] });
    await onMessage(ENV as never, message(), ME);
    assert.equal(posts(calls).length, 1);
    assert.match(posts(calls)[0].body.content, /⛔ Only mentors and admins/);
    assert.ok(!calls.some((c) => c.url.startsWith("https://api.github.com")));
  });

  test("messages not for Lumi cost nothing", async () => {
    const calls = mockNetwork(0);
    await onMessage(ENV as never, message({ mentions: [] }), ME);
    assert.equal(calls.length, 0);
  });
});

/** A fake socket and storage for the Gateway. */
function fakeGateway(stored: Record<string, unknown> = {}, env: object = ENV) {
  const store = new Map(Object.entries(stored));
  const alarms: number[] = [];
  const state = {
    storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => store.delete(k),
      setAlarm: async (when: number) => void alarms.push(when),
    },
  };
  const sent: any[] = [];
  const socket = { send: (s: string) => sent.push(JSON.parse(s)), accept() {}, addEventListener() {}, close() {} };
  const net = mock.method(globalThis, "fetch", async () => Object.assign(new Response(null), { webSocket: socket }));
  const gw = new LumiGateway(state, env as never);
  return { gw, store, alarms, sent, net };
}

const frame = (t: string, d: object, s = 1) => JSON.stringify({ op: 0, s, t, d });
const HELLO = JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } });

describe("LumiGateway", () => {
  test("HELLO logs in with the message intents and schedules a heartbeat", async () => {
    const { gw, alarms, sent } = fakeGateway();
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } }));
    assert.equal(sent[0].op, 2);
    assert.equal(sent[0].d.intents, INTENTS);
    assert.equal(INTENTS & (1 << 15), 1 << 15, "MESSAGE_CONTENT");
    assert.equal(alarms.length, 1);
  });

  test("READY remembers the session, and the next HELLO resumes it", async () => {
    const { gw, store, sent } = fakeGateway();
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 0, s: 1, t: "READY", d: { user: { id: ME }, session_id: "s1", resume_gateway_url: "wss://resume.test" } }));
    assert.equal(store.get("session"), "s1");
    assert.equal(gw.me, ME);
    await gw.frame(JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } }));
    assert.deepEqual(sent.at(-1), { op: 6, d: { token: "bt", session_id: "s1", seq: 1 } });
  });

  test("MESSAGE_CREATE goes to the chat handler", async () => {
    const { gw } = fakeGateway({ me: ME });
    const seen: unknown[] = [];
    gw.handle = async (_env, msg, me) => void seen.push([msg, me]);
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 0, s: 5, t: "MESSAGE_CREATE", d: { id: "m9" } }));
    assert.deepEqual(seen, [[{ id: "m9" }, ME]]);
    assert.equal(gw.seq, 5);
  });

  test("an invalid session that can't resume forgets it", async () => {
    const { gw, store } = fakeGateway({ session: "s1", resume: "wss://r", seq: 9 });
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 9, d: false }));
    assert.equal(store.has("session"), false);
    assert.equal(gw.ws, null);
  });

  test("a missed heartbeat ACK reconnects", async () => {
    const { gw, sent } = fakeGateway();
    await gw.ensure();
    await gw.alarm(); // sends a heartbeat, now waiting for the ACK
    assert.equal(sent.at(-1).op, 1);
    const first = gw.ws;
    await gw.alarm(); // no ACK came: drop and connect again
    assert.ok(gw.ws);
    assert.notEqual(gw.ws, null);
    assert.ok(first);
  });
});

/** The Crumb bot's environment: its own token and a fake crumb-discord binding that records each call. */
function crumbEnv(dispatch: (event: any) => Promise<unknown> = async () => undefined) {
  const events: any[] = [];
  const env = { ...ENV, CRUMB_DISCORD_BOT_TOKEN: "ct", CRUMB_BOT: { dispatch: (e: any) => { events.push(e); return dispatch(e); } } };
  return { env, events };
}

describe("LumiGateway, one instance per bot", () => {
  test("Lumi's instance from before (no saved bot name) resumes its session as Lumi", async () => {
    const { gw, sent, store } = fakeGateway({ session: "s1", resume: "wss://resume.test", seq: 4, me: ME });
    const res = await gw.fetch(new Request("https://lumi.internal/ensure?bot=lumi"));
    assert.equal(await res.text(), `lumi: connected, logged in as ${ME}`);
    await gw.frame(HELLO);
    assert.deepEqual(sent.at(-1), { op: 6, d: { token: "bt", session_id: "s1", seq: 4 } });
    assert.equal(store.get("session"), "s1");
  });

  test("an alarm in an instance that was never named runs it as Lumi", async () => {
    const { gw, sent } = fakeGateway();
    await gw.alarm();
    await gw.frame(HELLO);
    assert.equal(gw.name, "lumi");
    assert.equal(sent[0].d.intents, INTENTS);
    assert.deepEqual(sent[0].d.properties, { os: "cloudflare", browser: "lumi", device: "lumi" });
  });

  test("Lumi's MESSAGE_CREATE goes to chat, and nothing is forwarded even with a Crumb binding", async () => {
    const { env, events } = crumbEnv();
    const { gw } = fakeGateway({ me: ME }, env);
    const seen: unknown[] = [];
    gw.handle = async (_env, msg) => void seen.push(msg);
    await gw.fetch(new Request("https://lumi.internal/ensure?bot=lumi"));
    await gw.frame(frame("MESSAGE_CREATE", { id: "m1" }));
    await gw.frame(frame("GUILD_CREATE", { id: "g1" }));
    await gw.forwarding;
    assert.deepEqual(seen, [{ id: "m1" }]);
    assert.deepEqual(events, []);
  });

  test("the crumb instance logs in with its own token, intents and name, and keeps its name", async () => {
    const { env } = crumbEnv();
    const { gw, sent, store } = fakeGateway({}, env);
    const res = await gw.fetch(new Request("https://lumi.internal/ensure?bot=crumb"));
    assert.equal(await res.text(), "crumb: connected");
    assert.equal(store.get("bot"), "crumb");
    await gw.frame(HELLO);
    assert.equal(sent[0].op, 2);
    assert.equal(sent[0].d.token, "ct");
    assert.equal(sent[0].d.intents, CRUMB_INTENTS);
    assert.equal(CRUMB_INTENTS, 1 | (1 << 9) | (1 << 12) | (1 << 15));
    assert.deepEqual(sent[0].d.properties, { os: "cloudflare", browser: "crumb", device: "crumb" });
    // A restarted object reads its name back; a later request can't rename it.
    const again = new LumiGateway({ storage: { get: async (k: string) => store.get(k), put: async () => undefined, delete: async () => true, setAlarm: async () => undefined } }, env as never);
    assert.equal(await again.bot("lumi"), "crumb");
  });

  test("the crumb instance forwards READY (user id only), MESSAGE_CREATE, GUILD_CREATE and GUILD_DELETE", async () => {
    const { env, events } = crumbEnv();
    const { gw, store } = fakeGateway({ bot: "crumb" }, env);
    gw.handle = async () => assert.fail("Lumi's chat must not see the Crumb bot's messages");
    await gw.ensure();
    await gw.frame(frame("READY", { user: { id: "777" }, session_id: "secret-session", resume_gateway_url: "wss://r" }, 1));
    await gw.frame(frame("MESSAGE_CREATE", { id: "m1", content: "hi" }, 2));
    await gw.frame(frame("GUILD_CREATE", { id: "g1", name: "Guild" }, 3));
    await gw.frame(frame("GUILD_DELETE", { id: "g1" }, 4));
    await gw.frame(frame("TYPING_START", { channel_id: "c1" }, 5));
    await gw.forwarding;
    assert.deepEqual(events, [
      { bot: "crumb", t: "READY", d: { user_id: "777" }, me: "777" },
      { bot: "crumb", t: "MESSAGE_CREATE", d: { id: "m1", content: "hi" }, me: "777" },
      { bot: "crumb", t: "GUILD_CREATE", d: { id: "g1", name: "Guild" }, me: "777" },
      { bot: "crumb", t: "GUILD_DELETE", d: { id: "g1" }, me: "777" },
    ]);
    assert.equal(store.get("session"), "secret-session");
    assert.equal(gw.seq, 5);
  });

  test("the crumb instance stays off without its token or without the binding", async () => {
    const { env } = crumbEnv();
    const { CRUMB_BOT: _binding, ...noBinding } = env;
    for (const without of [{ ...env, CRUMB_DISCORD_BOT_TOKEN: undefined }, noBinding]) {
      const { gw, net, alarms, store } = fakeGateway({ bot: "crumb" }, without);
      const res = await gw.fetch(new Request("https://lumi.internal/ensure?bot=crumb"));
      assert.equal(await res.text(), "crumb: off");
      await gw.alarm();
      assert.equal(net.mock.callCount(), 0);
      assert.equal(gw.ws, null);
      assert.deepEqual(alarms, []);
      assert.equal(store.has("error"), false);
      assert.deepEqual(enabledBots(without as never), ["lumi"]);
    }
    assert.deepEqual(enabledBots(env as never), ["lumi", "crumb"]);
  });

  test("a failing Crumb Worker is saved as the last error and the connection stays up", async () => {
    const { env } = crumbEnv(async () => { throw new Error("crumb-discord is down"); });
    const { gw, store, sent } = fakeGateway({ bot: "crumb", me: "777" }, env);
    await gw.ensure();
    const socket = gw.ws;
    await gw.frame(frame("MESSAGE_CREATE", { id: "m1" }, 2));
    await gw.forwarding;
    assert.match(String(store.get("error")), /forwarding MESSAGE_CREATE to crumb-discord failed: crumb-discord is down/);
    assert.equal(gw.ws, socket);
    assert.equal(gw.seq, 2);
    await gw.alarm(); // heartbeats carry on
    assert.deepEqual(sent.at(-1), { op: 1, d: 2 });
    const res = await gw.fetch(new Request("https://lumi.internal/status?bot=crumb"));
    assert.match(await res.text(), /^crumb: connected, logged in as 777; last error: .*crumb-discord is down/);
  });

  test("a Crumb Worker that throws at once or never answers doesn't hold up the gateway", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { env } = crumbEnv(() => new Promise(() => undefined)); // never settles
      const { gw, store } = fakeGateway({ bot: "crumb", me: "777" }, env);
      await gw.ensure();
      await gw.frame(frame("MESSAGE_CREATE", { id: "m1" }, 2)); // returns without waiting for the Crumb Worker
      assert.equal(store.has("error"), false);
      mock.timers.tick(FORWARD_TIMEOUT_MS);
      await gw.forwarding;
      assert.match(String(store.get("error")), /forwarding MESSAGE_CREATE to crumb-discord failed: timed out/);
      assert.ok(gw.ws);

      const sync = crumbEnv(() => { throw new Error("boom"); });
      const second = fakeGateway({ bot: "crumb", me: "777" }, sync.env);
      await second.gw.ensure();
      await second.gw.frame(frame("GUILD_CREATE", { id: "g1" }, 3));
      await second.gw.forwarding;
      assert.match(String(second.store.get("error")), /forwarding GUILD_CREATE to crumb-discord failed: boom/);
      assert.ok(second.gw.ws);
    } finally {
      mock.timers.reset();
    }
  });
});

describe("the Worker and the gateway instances", () => {
  /** A fake GATEWAY namespace that records which instance got which URL. */
  function namespace() {
    const hits: string[] = [];
    const ns = {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({ fetch: async (url: string) => { hits.push(`${id} ${url}`); return new Response(`${id}: connected`); } }),
    };
    return { ns, hits };
  }
  const ctx = () => { const waits: Promise<unknown>[] = []; return { waits, waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} }; };

  test("the minute cron keeps Lumi up, and the Crumb bot only once it is set up", async () => {
    for (const [env, expected] of [
      [ENV, ["lumi https://lumi.internal/ensure?bot=lumi"]],
      [crumbEnv().env, ["lumi https://lumi.internal/ensure?bot=lumi", "crumb https://lumi.internal/ensure?bot=crumb"]],
    ] as const) {
      const { ns, hits } = namespace();
      const c = ctx();
      await worker.scheduled({ cron: "* * * * *" }, { ...env, GATEWAY: ns } as never, c as never);
      await Promise.all(c.waits);
      assert.deepEqual(hits, expected);
    }
  });

  test("/gateway reports each bot, without waking one that is off", async () => {
    const { ns, hits } = namespace();
    assert.deepEqual(await gatewayStatus({ ...ENV, GATEWAY: ns } as never), ["lumi: connected", "crumb: off"]);
    assert.deepEqual(hits, ["lumi https://lumi.internal/status?bot=lumi"]);
    const res = await worker.fetch(new Request("https://lumi.test/gateway"), { ...crumbEnv().env, GATEWAY: ns } as never, ctx() as never);
    assert.equal(await res.text(), "lumi: connected\ncrumb: connected");
  });
});
