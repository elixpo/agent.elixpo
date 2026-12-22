// Lumi's answers, issue flow and GitHub permissions, with fetch mocked. Run with `npm test`.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { ASK_SYSTEM, parseDraft } from "../src/ai.ts";
import { CONTEXT } from "../src/context.ts";
import { neutralise, tier } from "../src/github.ts";
import worker, { field } from "../src/index.ts";

const hex = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as ArrayBuffer).toString("hex");
const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const PUBLIC_KEY = hex(await crypto.subtle.exportKey("raw", keys.publicKey));

const MENTOR_ROLE = "222";
const ENV = {
  DISCORD_PUBLIC_KEY: PUBLIC_KEY,
  GITHUB_ORG: "elixpo",
  STATUS_FEED: "https://status.test/feed.json",
  GSOC_SITE: "https://gsoc.test",
  POLLINATIONS_KEY: "pk",
  GITHUB_WRITE_TOKEN: "gw",
  AUDIT_WEBHOOK: "https://discord.test/audit",
  STAFF_ROLE_IDS: `111,${MENTOR_ROLE}`,
};

const member = (roles: string[] = [], permissions = "0") => ({ roles, permissions, user: { id: "42", username: "ada" } });

interface Call { url: string; method: string; body: any }

/** Sends one signed interaction and waits for everything Lumi does after answering. */
async function send(interaction: object, env: object = ENV) {
  const body = JSON.stringify({ application_id: "app", token: "tok", ...interaction });
  const timestamp = "1700000000";
  const signature = hex(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body)));
  const request = new Request("https://lumi.test/", {
    method: "POST", headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp }, body,
  });
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(request, env as never, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never);
  const json = await response.json();
  await Promise.all(pending);
  return json as any;
}

/** Mocks fetch: the text model answers `answer`, GitHub answers like it created issue #7. */
function mockNetwork(answer = "Start with the contributor guide.") {
  const calls: Call[] = [];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.url.includes("pollinations")) return Response.json({ choices: [{ message: { content: answer } }] });
    if (call.url.startsWith("https://api.github.com")) {
      return Response.json({ number: 7, html_url: "https://github.com/elixpo/crumb.elixpo/issues/7" }, { status: call.method === "POST" ? 201 : 200 });
    }
    return new Response(null, { status: 204 });
  });
  return calls;
}

const patched = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/messages/@original") && c.method === "PATCH").at(-1)?.body;

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

describe("tier", () => {
  test("Administrator permission makes an admin", () => assert.equal(tier(member([], "8"), ENV), "admin"));
  test("a staff role makes a mentor", () => assert.equal(tier(member([MENTOR_ROLE]), ENV), "mentor"));
  test("anyone else is a member", () => assert.equal(tier(member(["999"]), ENV), "member"));
  test("bad or missing data is a member", () => {
    assert.equal(tier(undefined, ENV), "member");
    assert.equal(tier({ permissions: "not a number" }, ENV), "member");
    assert.equal(tier(member([MENTOR_ROLE]), { ...ENV, STAFF_ROLE_IDS: "" }), "member");
  });
});

describe("helpers", () => {
  test("neutralise stops GitHub pings", () => {
    assert.equal(neutralise("thanks @octocat"), "thanks @\u200boctocat");
    assert.equal(neutralise("a @ b"), "a @ b");
  });

  test("parseDraft reads the model's JSON", () => {
    const d = parseDraft('```json\n{"title":"Crash on save","body":"## What happens\\nIt crashes.","kind":"bug"}\n```', "", "x");
    assert.deepEqual(d, { title: "Crash on save", body: "## What happens\nIt crashes.", kind: "bug" });
  });

  test("parseDraft falls back to the member's words", () => {
    const d = parseDraft("not json", "", "Saving crashes the editor\nwhen the file is big");
    assert.equal(d.title, "Saving crashes the editor");
    assert.equal(d.body, "Saving crashes the editor\nwhen the file is big");
    assert.equal(d.kind, "feature");
  });

  test("field reads a submitted form", () => {
    const data = { components: [{ type: 1, components: [{ type: 4, custom_id: "details", value: "hello" }] }] };
    assert.equal(field(data, "details"), "hello");
    assert.equal(field(data, "title"), "");
  });

  test("the context never claims GSoC acceptance", () => {
    assert.match(CONTEXT, /applying to be a mentoring organisation/);
    assert.match(ASK_SYSTEM, /Never say it has been accepted/);
    assert.match(CONTEXT, /crumb\.elixpo/);
  });
});

describe("/ask", () => {
  const ask = (question: string, extra: object[] = []) => ({
    type: 2, member: member(), data: { type: 1, name: "ask", options: [{ name: "question", type: 3, value: question }, ...extra] },
  });

  test("answers publicly with the model's text and Elixpo's context", async () => {
    const calls = mockNetwork("Read the contributor guide first.");
    assert.deepEqual(await send(ask("How do I start?")), { type: 5 });
    const model = calls.find((c) => c.url.includes("pollinations"))!;
    assert.equal(model.body.model, "openai/gpt-5.4-nano");
    assert.match(model.body.messages[0].content, /ELIXPO CONTEXT/);
    assert.equal(model.body.messages[1].content, "How do I start?");
    const [embed] = patched(calls).embeds;
    assert.equal(embed.description, "Read the contributor guide first.");
    assert.match(embed.title, /How do I start\?/);
  });

  test("private answers are ephemeral", async () => {
    mockNetwork();
    assert.deepEqual(await send(ask("hi", [{ name: "private", type: 5, value: true }])), { type: 5, data: { flags: 64 } });
  });

  test("says so when the text model isn't set up", async () => {
    const calls = mockNetwork();
    await send(ask("hi"), { ...ENV, POLLINATIONS_KEY: undefined });
    assert.match(patched(calls).embeds[0].description, /isn't set up yet/);
  });

  test("slows down people who ask too fast", async () => {
    const calls = mockNetwork();
    const env = { ...ENV, LIMITER: { limit: async () => ({ success: false }) } };
    const reply = await send(ask("hi"), env);
    assert.equal(reply.type, 4);
    assert.equal(reply.data.flags, 64);
    assert.equal(calls.length, 0);
  });
});

describe("Ask Lumi on a message", () => {
  test("explains the message privately", async () => {
    const calls = mockNetwork("That error means the build cache is stale.");
    const reply = await send({
      type: 2, member: member(),
      data: { type: 3, name: "Ask Lumi", target_id: "m1", resolved: { messages: { m1: { content: "cargo: error E0463", author: { username: "bob" } } } } },
    });
    assert.deepEqual(reply, { type: 5, data: { flags: 64 } });
    assert.match(calls.find((c) => c.url.includes("pollinations"))!.body.messages[1].content, /cargo: error E0463/);
    assert.equal(patched(calls).embeds[0].description, "That error means the build cache is stale.");
  });
});

describe("/issue", () => {
  test("opens a form for the project", async () => {
    const reply = await send({ type: 2, member: member(), data: { type: 1, name: "issue", options: [{ name: "project", type: 3, value: "crumb" }] } });
    assert.equal(reply.type, 9);
    assert.equal(reply.data.custom_id, "issue:crumb");
  });

  test("the form turns into a private draft with confirm buttons", async () => {
    const calls = mockNetwork('{"title":"Crash on save","body":"## What happens\\nIt crashes.","kind":"bug"}');
    const reply = await send({
      type: 5, member: member(),
      data: { custom_id: "issue:crumb", components: [
        { type: 1, components: [{ custom_id: "title", value: "" }] },
        { type: 1, components: [{ custom_id: "details", value: "When I save a big file the app crashes." }] },
      ] },
    });
    assert.deepEqual(reply, { type: 5, data: { flags: 64 } });
    const draft = patched(calls);
    assert.equal(draft.embeds[0].title, "Crash on save");
    assert.match(draft.embeds[0].footer.text, /elixpo\/crumb\.elixpo/);
    assert.deepEqual(draft.components[0].components.map((b: any) => b.custom_id), ["issue-ok:crumb", "issue-no"]);
  });

  test("confirming opens the issue, announces it and logs it", async () => {
    const calls = mockNetwork();
    const reply = await send({
      type: 3, member: member(),
      data: { custom_id: "issue-ok:crumb" },
      message: { embeds: [{ title: "Crash on save", description: "It crashes. cc @octocat" }] },
    });
    assert.equal(reply.type, 7);
    assert.deepEqual(reply.data.components, []);
    const created = calls.find((c) => c.url === "https://api.github.com/repos/elixpo/crumb.elixpo/issues")!;
    assert.equal(created.method, "POST");
    assert.equal(created.body.title, "Crash on save");
    assert.match(created.body.body, /cc @\u200boctocat/);
    assert.match(created.body.body, /Opened from the Elixpo Discord by \*\*ada\*\* through Lumi/);
    const announced = calls.find((c) => c.url.endsWith("/webhooks/app/tok") && c.method === "POST")!;
    assert.match(announced.body.content, /crumb\.elixpo#7/);
    assert.deepEqual(announced.body.allowed_mentions, { parse: [] });
    assert.ok(calls.some((c) => c.url === ENV.AUDIT_WEBHOOK), "the action is logged");
  });

  test("cancelling opens nothing", async () => {
    const calls = mockNetwork();
    const reply = await send({ type: 3, member: member(), data: { custom_id: "issue-no" }, message: { embeds: [] } });
    assert.equal(reply.type, 7);
    assert.equal(calls.length, 0);
  });
});

describe("/gh", () => {
  const rename = (m: object) => ({
    type: 2, member: m,
    data: { type: 1, name: "gh", options: [{ type: 1, name: "title", options: [
      { name: "project", type: 3, value: "crumb" }, { name: "number", type: 4, value: 12 }, { name: "text", type: 3, value: "Better title" },
    ] }] },
  });

  test("members are refused before anything happens", async () => {
    const calls = mockNetwork();
    const reply = await send(rename(member(["999"])));
    assert.equal(reply.type, 4);
    assert.equal(reply.data.flags, 64);
    assert.match(reply.data.embeds[0].title, /Mentors and admins only/);
    assert.equal(calls.length, 0);
  });

  test("a mentor can rename, and it is logged", async () => {
    const calls = mockNetwork();
    assert.deepEqual(await send(rename(member([MENTOR_ROLE]))), { type: 5, data: { flags: 64 } });
    const edit = calls.find((c) => c.url === "https://api.github.com/repos/elixpo/crumb.elixpo/issues/12")!;
    assert.equal(edit.method, "PATCH");
    assert.deepEqual(edit.body, { title: "Better title" });
    assert.match(patched(calls).embeds[0].title, /Renamed crumb\.elixpo#12/);
    const log = calls.find((c) => c.url === ENV.AUDIT_WEBHOOK)!;
    assert.match(log.body.embeds[0].description, /<@42> \(ada, mentor\)/);
  });

  test("an admin passes through the Administrator permission alone", async () => {
    const calls = mockNetwork();
    await send(rename(member([], "8")));
    assert.ok(calls.some((c) => c.method === "PATCH" && c.url.endsWith("/issues/12")));
  });

  test("a form submission is checked again", async () => {
    const calls = mockNetwork();
    const reply = await send({ type: 5, member: member(), data: { custom_id: "gh-describe:crumb:12", components: [] } });
    assert.match(reply.data.embeds[0].title, /Mentors and admins only/);
    assert.equal(calls.length, 0);
  });
});
