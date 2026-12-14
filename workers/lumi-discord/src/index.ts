/**
 * Lumi: Elixpo's Discord bot, as an HTTP interactions endpoint on Cloudflare Workers.
 *
 * Discord POSTs each slash command here. Lumi verifies the Ed25519 signature,
 * answers read-only commands from public data (status.elixpo.com, GitHub, the
 * GSoC site) and never changes anything. Feeds (#status, #pr-updates) are
 * posted separately through channel webhooks.
 */

interface Env {
  DISCORD_PUBLIC_KEY: string;
  GITHUB_TOKEN?: string; // optional: raises the GitHub rate limit; needs no scopes
  GITHUB_ORG: string;
  STATUS_FEED: string;
  GSOC_SITE: string;
}

type Json = Record<string, any>;

const UA = "elixpo-lumi (+https://github.com/elixpo/agent.elixpo)";
const GREEN = 0x0b623c;
const NO_PINGS = { parse: [] as string[] };

// Repos the /changelog and /warmups commands accept (public repos only).
export const PROJECTS: Record<string, string> = {
  crumb: "crumb.elixpo",
  lixblogs: "blogs.elixpo",
  lixsketch: "sketch.elixpo",
  falera: "falera",
  accounts: "accounts.elixpo",
  mails: "mails.elixpo",
  elixpo: "elixpo",
  agent: "agent.elixpo",
  status: "status.elixpo",
  gsoc: "gsoc",
};

// From elixpo/gsoc content/ideas/*.md (slug, title, project).
export const IDEAS: [string, string, string][] = [
  ["oreo-badge-simulator", "Falera Simulator: FaleraOS and its CLI without a badge", "Falera"],
  ["falera-update-trust", "FaleraOS update trust: signed OTA and App Store", "Falera"],
  ["crumb-sandbox", "Crumb Sandbox: one policy for everything an agent runs", "Crumb"],
  ["crumb-connector-contract", "Crumb connector contract and offline conformance kit", "Crumb"],
  ["lixblogs-read-access-policy", "LixBlogs Access Policy: one read rule for every route", "LixBlogs"],
  ["lixsketch-agent-editing", "LixSketch collaborative agent editing", "LixSketch"],
  ["accessible-lixsketch-canvas", "Accessible LixSketch canvas", "LixSketch"],
  ["lixblogs-markdown-converter", "LixBlogs Markdown converter: one round trip for every path", "LixBlogs"],
];

const HEALTH: Record<string, string> = { operational: "🟢", degraded: "🟡", outage: "🔴", idle: "⚪" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function verify(request: Request, body: string, publicKey: string): Promise<boolean> {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signature || !timestamp || !publicKey) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, hexToBytes(signature), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

async function getJson(url: string, env: Env, github = false): Promise<any> {
  const headers: Record<string, string> = { "user-agent": UA, accept: "application/json" };
  if (github) {
    headers.accept = "application/vnd.github+json";
    if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }
  const res = await fetch(url, { headers, cf: { cacheTtl: 60 } } as RequestInit);
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

function option(data: Json, name: string): string | undefined {
  return (data.options || []).find((o: Json) => o.name === name)?.value;
}

function embed(title: string, description: string, url?: string): Json {
  return { title, description: description.slice(0, 4096), url, color: GREEN, footer: { text: "Lumi · Elixpo" } };
}

export async function statusReply(env: Env): Promise<Json> {
  const data = await getJson(env.STATUS_FEED, env);
  const products: Json[] = data.products || [];
  const down = products.filter((p) => p.health === "outage" || p.health === "degraded");
  const lines = products.map((p) => `${HEALTH[p.health] || "⚪"} **${p.label}** · ${Number(p.uptime24hPct ?? 0).toFixed(2)}% (24 h)`);
  const head = down.length ? `${down.length} service(s) need attention.` : "All monitored services are operational.";
  return { embeds: [embed("Elixpo service status", `${head}\n\n${lines.join("\n")}`, "https://status.elixpo.com")] };
}

export async function warmupsReply(env: Env, project?: string): Promise<Json> {
  const scope = project && PROJECTS[project] ? `repo:${env.GITHUB_ORG}/${PROJECTS[project]}` : `org:${env.GITHUB_ORG}`;
  const q = encodeURIComponent(`${scope} is:issue is:open label:warm-up no:assignee`);
  const data = await getJson(`https://api.github.com/search/issues?q=${q}&per_page=10&sort=created`, env, true);
  const items: Json[] = data.items || [];
  const lines = items.map((i) => `• [${i.repository_url.split("/").pop()}#${i.number}](${i.html_url}) ${i.title}`);
  const body = lines.length
    ? `${lines.join("\n")}\n\nComment on the issue before you start, so two people don't take the same one.`
    : "No open, unassigned warm-ups right now. Ask in the warm-up channel and a mentor will point you to one.";
  return { embeds: [embed(`Open warm-up issues${project ? ` · ${project}` : ""}`, body)] };
}

export async function changelogReply(env: Env, project: string): Promise<Json> {
  const repo = PROJECTS[project];
  if (!repo) return { content: "Unknown project.", flags: 64 };
  const pulls: Json[] = await getJson(
    `https://api.github.com/repos/${env.GITHUB_ORG}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30`,
    env,
    true,
  );
  const merged = pulls.filter((p) => p.merged_at).slice(0, 8);
  const lines = merged.map((p) => `• [#${p.number}](${p.html_url}) ${p.title} · ${String(p.merged_at).slice(0, 10)}`);
  return {
    embeds: [embed(`Recently merged in ${repo}`, lines.join("\n") || "Nothing merged recently.", `https://github.com/${env.GITHUB_ORG}/${repo}/pulls?q=is%3Amerged`)],
  };
}

export function ideasReply(env: Env): Json {
  const lines = IDEAS.map(([slug, title, project]) => `• **${project}** · [${title}](${env.GSOC_SITE}/ideas/${slug}/)`);
  return {
    embeds: [
      embed(
        "GSoC 2027 project ideas",
        `Elixpo is applying to be a Google Summer of Code 2027 mentoring organisation.\n\n${lines.join("\n")}`,
        `${env.GSOC_SITE}/ideas/`,
      ),
    ],
  };
}

export function linksReply(env: Env): Json {
  const links = [
    ["Elixpo", "https://elixpo.com"],
    ["GSoC 2027 site", env.GSOC_SITE],
    ["Contributor guide", `${env.GSOC_SITE}/contributor-guide/`],
    ["GitHub", `https://github.com/${env.GITHUB_ORG}`],
    ["Discussions", `https://github.com/orgs/${env.GITHUB_ORG}/discussions`],
    ["Service status", "https://status.elixpo.com"],
  ];
  return { embeds: [embed("Elixpo links", links.map(([n, u]) => `• [${n}](${u})`).join("\n"))] };
}

const HELP =
  "**Lumi commands**\n" +
  "`/status` service health from status.elixpo.com\n" +
  "`/warmups [project]` open, unassigned warm-up issues\n" +
  "`/changelog <project>` recently merged pull requests\n" +
  "`/ideas` GSoC 2027 project ideas\n" +
  "`/links` the links you need";

async function followUp(appId: string, token: string, make: () => Promise<Json>): Promise<void> {
  let body: Json;
  try {
    body = await make();
  } catch (err) {
    body = { content: `Sorry, I couldn't fetch that just now (${(err as Error).message}). Try again in a minute.` };
  }
  await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ allowed_mentions: NO_PINGS, ...body }),
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "GET") return new Response("Lumi is running.", { status: 200 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const body = await request.text();
    if (!(await verify(request, body, env.DISCORD_PUBLIC_KEY))) return new Response("Bad signature", { status: 401 });

    const interaction = JSON.parse(body) as Json;
    if (interaction.type === 1) return json({ type: 1 }); // PING
    if (interaction.type !== 2) return json({ type: 4, data: { content: "Unsupported interaction.", flags: 64 } });

    const data = interaction.data || {};
    const reply = (content: Json) => json({ type: 4, data: { allowed_mentions: NO_PINGS, ...content } });
    const deferred = (make: () => Promise<Json>) => {
      ctx.waitUntil(followUp(interaction.application_id, interaction.token, make));
      return json({ type: 5 }); // "Lumi is thinking…"
    };

    switch (data.name) {
      case "help":
        return reply({ content: HELP, flags: 64 });
      case "ideas":
        return reply(ideasReply(env));
      case "links":
        return reply(linksReply(env));
      case "status":
        return deferred(() => statusReply(env));
      case "warmups":
        return deferred(() => warmupsReply(env, option(data, "project")));
      case "changelog":
        return deferred(() => changelogReply(env, option(data, "project") || "crumb"));
      default:
        return reply({ content: "I don't know that command yet. Try `/help`.", flags: 64 });
    }
  },
};
