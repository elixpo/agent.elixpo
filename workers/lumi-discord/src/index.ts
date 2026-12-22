/**
 * Lumi: Elixpo's Discord bot, as an HTTP interactions endpoint on Cloudflare Workers.
 *
 * Discord POSTs every slash command, message command, button press and form here; Lumi verifies
 * the Ed25519 signature and answers. Nothing stays running, so it costs nothing while idle.
 *
 * - Reads: /status, /warmups, /changelog, /ideas, /links, /help (public data only).
 * - Answers: /ask and "Ask Lumi" on a message, with one small text model and a fixed Elixpo context.
 * - Acts on GitHub, by role: anyone can open an issue with /issue (Lumi drafts it, they confirm);
 *   mentors and admins can edit issues and pull requests with /gh. Every action goes to #mod-log.
 * Feeds (#status, #pr-updates, #announcements) are posted separately through channel webhooks.
 */

import { aboutReply, askReply, draftIssue } from "./ai.ts";
import { IDEAS, IDEA_FACTS, LOOK, PROJECTS } from "./data.ts";
import type { Env, Json } from "./env.ts";
import { asker, audit, canEdit, createIssue, gh, staffAction, tier } from "./github.ts";
import { COLOR, ELIXPO_ICON, EPHEMERAL, NO_PINGS, UA, actions, ago, buttons, card, clip, errorReply, notice } from "./ui.ts";

export { IDEAS, IDEA_FACTS, LOOK, PROJECTS } from "./data.ts";
export { ago, buttons, card } from "./ui.ts";
export type { Env } from "./env.ts";

const HEALTH: Record<string, [string, string]> = {
  operational: ["🟢", "Operational"],
  degraded: ["🟡", "Degraded"],
  outage: ["🔴", "Down"],
  idle: ["⚪", "No traffic"],
};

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

/** An option of a slash command, or of its subcommand. */
function option(data: Json, name: string): any {
  const opts: Json[] = data.options || [];
  const sub = opts.find((o) => o.type === 1);
  return (sub ? sub.options || [] : opts).find((o: Json) => o.name === name)?.value;
}

/** A text field of a submitted form. */
export function field(data: Json, id: string): string {
  for (const row of data.components || []) {
    for (const c of row.components || (row.component ? [row.component] : [])) {
      if (c.custom_id === id) return String(c.value ?? "");
    }
  }
  return "";
}

// ── Read-only replies ─────────────────────────────────────────────────────────

export async function statusReply(env: Env): Promise<Json> {
  const data = await getJson(env.STATUS_FEED, env);
  const products: Json[] = data.products || [];
  const by = (h: string) => products.filter((p) => p.health === h);
  const down = by("outage").length, degraded = by("degraded").length;
  const color = down ? COLOR.down : degraded ? COLOR.warn : COLOR.ok;
  const headline = down
    ? `🔴 **${down} service${down > 1 ? "s are" : " is"} down.**`
    : degraded
      ? `🟡 **${degraded} service${degraded > 1 ? "s are" : " is"} degraded.**`
      : "🟢 **All monitored services are operational.**";
  const fields = (["outage", "degraded", "operational", "idle"] as const)
    .filter((h) => by(h).length)
    .map((h) => ({
      name: `${HEALTH[h][0]} ${HEALTH[h][1]} (${by(h).length})`,
      value: clip(by(h).map((p) => `\`${Number(p.uptime24hPct ?? 0).toFixed(1).padStart(5)}%\` ${p.label}`).join("\n"), 1024),
      inline: false,
    }));
  return {
    embeds: [card({
      title: "Elixpo service status", url: "https://status.elixpo.com", color,
      description: `${headline}\nUptime over the last 24 hours, from status.elixpo.com.`,
      thumbnail: LOOK.status.icon, fields, footer: `${products.length} services monitored`,
    })],
    components: buttons(["Open the status page", "https://status.elixpo.com", "📡"]),
  };
}

export async function warmupsReply(env: Env, project?: string): Promise<Json> {
  const look = project ? LOOK[project] : undefined;
  const scope = project && PROJECTS[project] ? `repo:${env.GITHUB_ORG}/${PROJECTS[project]}` : `org:${env.GITHUB_ORG}`;
  const query = `${scope} is:issue is:open label:warm-up no:assignee`;
  const data = await getJson(`https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=8&sort=created`, env, true);
  const items: Json[] = data.items || [];
  const search = `https://github.com/search?q=${encodeURIComponent(query)}&type=issues`;
  const fields = items.map((i) => ({
    name: clip(`${i.repository_url.split("/").pop()} #${i.number}`, 256),
    value: clip(`[${i.title}](${i.html_url})\nopened ${ago(i.created_at)} · 💬 ${i.comments}`, 1024),
  }));
  return {
    embeds: [card({
      title: `🧩 Open warm-up issues${look ? ` · ${look.name}` : ""}`, url: search, color: look?.color ?? COLOR.brand,
      thumbnail: look?.icon,
      description: items.length
        ? `**${data.total_count}** open and unassigned${data.total_count > items.length ? `; the ${items.length} newest are below` : ""}.\nComment on the issue before you start, so two people don't take the same one.`
        : "No open, unassigned warm-ups right now. Ask in #warm-up-help and a mentor will point you to one.",
      fields, footer: "From GitHub · label: warm-up, no assignee",
    })],
    components: buttons(["See them all on GitHub", search, "🔎"], ["Contributor guide", `${env.GSOC_SITE}/contributor-guide/`, "🧭"]),
  };
}

export async function changelogReply(env: Env, project: string): Promise<Json> {
  const repo = PROJECTS[project];
  const look = LOOK[project];
  if (!repo) return { embeds: [card({ title: "Unknown project", color: COLOR.down, description: "Pick one from the list." })] };
  const pulls: Json[] = await getJson(
    `https://api.github.com/repos/${env.GITHUB_ORG}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30`,
    env,
    true,
  );
  const merged = pulls.filter((p) => p.merged_at).sort((a, b) => b.merged_at.localeCompare(a.merged_at)).slice(0, 8);
  const fields = merged.map((p) => ({
    name: clip(`#${p.number}`, 256),
    value: clip(`[${p.title}](${p.html_url})\nby @${p.user?.login} · merged ${ago(p.merged_at)}`, 1024),
  }));
  const repoUrl = `https://github.com/${env.GITHUB_ORG}/${repo}`;
  return {
    embeds: [card({
      title: `${look?.emoji ?? "🔀"} What's new in ${look?.name ?? repo}`, url: `${repoUrl}/pulls?q=is%3Apr+is%3Amerged`,
      color: look?.color, thumbnail: look?.icon,
      description: merged.length ? `The ${merged.length} most recently merged pull requests in **${repo}**.` : "Nothing merged recently.",
      fields, footer: `From GitHub · ${repo}`,
    })],
    components: buttons(["All merged PRs", `${repoUrl}/pulls?q=is%3Apr+is%3Amerged`, "🔀"], ["Repository", repoUrl, "📦"]),
  };
}

export function ideasReply(env: Env): Json {
  const order = ["Crumb", "LixBlogs", "LixSketch", "Falera"];
  const emoji: Record<string, string> = { Crumb: "🦀", LixBlogs: "✍️", LixSketch: "🎨", Falera: "🐼" };
  const fields = order.map((project) => ({
    name: `${emoji[project]} ${project}`,
    value: IDEAS.filter(([, , p]) => p === project).map(([slug, title]) => {
      const [hours, level, mentors] = IDEA_FACTS[slug] || [0, "", ""];
      return `[${title}](${env.GSOC_SITE}/ideas/${slug}/)\n\`${hours} h\` · ${level} · ${mentors}`;
    }).join("\n\n"),
  }));
  return {
    embeds: [card({
      title: "🌱 GSoC 2027 project ideas", url: `${env.GSOC_SITE}/ideas/`,
      thumbnail: "https://gsoc.elixpo.com/icon-512.png",
      description: "Elixpo is applying to be a mentoring organisation for Google Summer of Code 2027. Each idea has two mentors (primary / backup).",
      fields, footer: `${IDEAS.length} ideas · gsoc.elixpo.com`,
    })],
    components: buttons(
      ["All ideas", `${env.GSOC_SITE}/ideas/`, "💡"],
      ["Contributor guide", `${env.GSOC_SITE}/contributor-guide/`, "🧭"],
      ["Proposal guide", `${env.GSOC_SITE}/proposal/`, "📝"],
    ),
  };
}

export function linksReply(env: Env): Json {
  return {
    embeds: [card({
      title: "🔗 Elixpo links",
      description: "Everything in one place. Questions and decisions live on GitHub; this server is for quick help.",
      thumbnail: ELIXPO_ICON,
    })],
    components: buttons(
      ["Elixpo", "https://elixpo.com", "🏠"],
      ["GitHub", `https://github.com/${env.GITHUB_ORG}`, "🐙"],
      ["Discussions", `https://github.com/orgs/${env.GITHUB_ORG}/discussions`, "💬"],
      ["Status", "https://status.elixpo.com", "📡"],
      ["GSoC 2027", env.GSOC_SITE, "🌱"],
      ["Contributor guide", `${env.GSOC_SITE}/contributor-guide/`, "🧭"],
      ["Code of Conduct", `${env.GSOC_SITE}/code-of-conduct/`, "📜"],
    ),
  };
}

export function helpReply(staff = false): Json {
  const groups: [string, string[]][] = [
    ["💬 Ask", [
      "`/ask <question>` anything about Elixpo, its projects or GSoC 2027",
      "Right-click a message → **Apps → Ask Lumi** to get it explained (only you see the answer)",
    ]],
    ["🔎 Explore", [
      "`/status` health of every Elixpo service",
      "`/changelog <project>` what was merged lately",
      "`/ideas` the GSoC 2027 ideas, hours and mentors",
      "`/links` every link in one place",
    ]],
    ["🧩 Contribute", [
      "`/warmups [project]` open, unassigned warm-up issues",
      "`/issue <project>` describe a bug or idea; Lumi turns it into a clear GitHub issue and opens it once you confirm",
    ]],
  ];
  if (staff) {
    groups.push(["🛡️ Mentors and admins", [
      "`/gh title|describe|comment|label|assign|close|reopen` change any issue or pull request; each action is logged in #mod-log",
    ]]);
  }
  return {
    embeds: [card({
      title: "👋 Hi, I'm Lumi",
      description: "Elixpo's panda on Discord. I answer questions, look things up, and open GitHub issues for you.",
      color: COLOR.lumi,
      thumbnail: ELIXPO_ICON,
      fields: groups.map(([name, lines]) => ({ name, value: lines.join("\n") })),
      footer: "Only you can see this",
    })],
    flags: EPHEMERAL,
  };
}

// ── Issues ─────────────────────────────────────────────────────────────────────

export function issueModal(project: string): Json {
  const name = LOOK[project]?.name ?? PROJECTS[project];
  return {
    custom_id: `issue:${project}`,
    title: clip(`New issue for ${name}`, 45),
    components: [
      { type: 1, components: [{ type: 4, custom_id: "title", label: "Title (optional, Lumi can write one)", style: 1, max_length: 100, required: false, placeholder: "Login button does nothing on Firefox" }] },
      { type: 1, components: [{ type: 4, custom_id: "details", label: "What's the problem or idea?", style: 2, min_length: 20, max_length: 3000, required: true, placeholder: "What you did, what happened, what you expected. Paste errors and links." }] },
    ],
  };
}

const KIND: Record<string, string> = { bug: "🐞 Bug", feature: "✨ Feature", docs: "📚 Docs", question: "❓ Question" };

export async function issuePreview(env: Env, project: string, title: string, details: string): Promise<Json> {
  const repo = PROJECTS[project];
  const draft = await draftIssue(env, repo, title, details);
  return {
    embeds: [card({
      title: draft.title, description: draft.body, color: COLOR.lumi,
      footer: `Draft for ${env.GITHUB_ORG}/${repo} · ${KIND[draft.kind] ?? draft.kind} · only you can see this`,
    })],
    components: actions(["Open the issue", `issue-ok:${project}`, 3, "✅"], ["Cancel", "issue-no", 2]),
  };
}

// ── Discord plumbing ───────────────────────────────────────────────────────────

const hook = (appId: string, token: string) => `https://discord.com/api/v10/webhooks/${appId}/${token}`;

async function patchOriginal(appId: string, token: string, body: Json): Promise<void> {
  await fetch(`${hook(appId, token)}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ allowed_mentions: NO_PINGS, ...body }),
  });
}

async function followUp(appId: string, token: string, make: () => Promise<Json>): Promise<void> {
  let body: Json;
  try {
    body = await make();
  } catch (err) {
    body = errorReply((err as Error).message);
  }
  await patchOriginal(appId, token, body);
}

async function postFollowUp(appId: string, token: string, body: Json): Promise<void> {
  await fetch(hook(appId, token), {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ allowed_mentions: NO_PINGS, ...body }),
  });
}

/** Per-person limit on the commands that call the text model or GitHub. No binding, no limit. */
async function tooFast(env: Env, userId: string): Promise<boolean> {
  if (!env.LIMITER) return false;
  try {
    return !(await env.LIMITER.limit({ key: userId })).success;
  } catch {
    return false;
  }
}

const SLOW_DOWN = notice("One moment", "You're going a little fast. Try again in a minute.", COLOR.warn);
const STAFF_ONLY = notice(
  "Mentors and admins only",
  "Only mentors and admins can change existing issues and pull requests through Lumi. You can open a new issue with `/issue`.",
  COLOR.warn,
);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "GET") return new Response("Lumi is running.", { status: 200 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const body = await request.text();
    if (!(await verify(request, body, env.DISCORD_PUBLIC_KEY))) return new Response("Bad signature", { status: 401 });

    const interaction = JSON.parse(body) as Json;
    if (interaction.type === 1) return json({ type: 1 }); // PING

    const data = interaction.data || {};
    const appId = interaction.application_id, token = interaction.token;
    const who = asker(interaction);
    const reply = (content: Json) => json({ type: 4, data: { allowed_mentions: NO_PINGS, ...content } });
    const deferred = (make: () => Promise<Json>, privately = false) => {
      ctx.waitUntil(followUp(appId, token, make));
      return json(privately ? { type: 5, data: { flags: EPHEMERAL } } : { type: 5 }); // "Lumi is thinking…"
    };

    // Buttons on the issue preview.
    if (interaction.type === 3) {
      const id = String(data.custom_id || "");
      if (id === "issue-no") return json({ type: 7, data: { embeds: [card({ title: "Cancelled", description: "Nothing was opened.", color: COLOR.warn })], components: [] } });
      if (id.startsWith("issue-ok:")) {
        const project = id.slice("issue-ok:".length);
        const repo = PROJECTS[project];
        const draft = interaction.message?.embeds?.[0];
        if (!repo || !draft?.title) return reply(notice("That draft has expired", "Run `/issue` again.", COLOR.warn));
        ctx.waitUntil((async () => {
          try {
            const issue = await createIssue(env, repo, draft.title, draft.description || "", who.name);
            await patchOriginal(appId, token, {
              embeds: [card({ title: `✅ Opened ${repo}#${issue.number}`, url: issue.html_url, description: `**${draft.title}**\nThanks! Maintainers will triage it there.`, color: COLOR.ok })],
              components: buttons(["Open on GitHub", issue.html_url, "🐙"]),
            });
            await postFollowUp(appId, token, {
              content: `📝 <@${who.id}> opened **${repo}#${issue.number}**: [${clip(draft.title, 150)}](<${issue.html_url}>)`,
            });
            await audit(env, who, tier(interaction.member, env), `Opened ${repo}#${issue.number}`, issue.html_url);
          } catch (err) {
            await patchOriginal(appId, token, { ...errorReply((err as Error).message), components: [] });
          }
        })());
        // Remove the buttons at once, so a second click can't open the issue twice.
        return json({ type: 7, data: { embeds: [{ ...draft, footer: { text: "Opening the issue…" } }], components: [] } });
      }
      return reply(notice("That button has expired", "Run the command again.", COLOR.warn));
    }

    // Submitted forms.
    if (interaction.type === 5) {
      const id = String(data.custom_id || "");
      if (id.startsWith("issue:")) {
        const project = id.slice("issue:".length);
        if (!PROJECTS[project]) return reply(notice("Unknown project", "Pick one from the list.", COLOR.down));
        return deferred(() => issuePreview(env, project, field(data, "title").trim(), field(data, "details").trim()), true);
      }
      if (id.startsWith("gh-describe:")) {
        const t = tier(interaction.member, env);
        if (!canEdit(t)) return reply(STAFF_ONLY);
        const [, project, num] = id.split(":");
        const repo = PROJECTS[project];
        if (!repo) return reply(notice("Unknown project", "Pick one from the list.", COLOR.down));
        return deferred(async () => {
          const result = await staffAction(env, "describe", repo, Number(num), { text: field(data, "body") }, who.name);
          await audit(env, who, t, result.done, result.url);
          return { embeds: [card({ title: `✅ ${result.done}`, url: result.url, color: COLOR.ok })], components: buttons(["Open on GitHub", result.url, "🐙"]) };
        }, true);
      }
      return reply(notice("That form has expired", "Run the command again.", COLOR.warn));
    }

    if (interaction.type !== 2) return reply(notice("Unsupported", "I don't know how to handle that yet.", COLOR.warn));

    // Message command: right-click → Apps → Ask Lumi.
    if (data.type === 3) {
      if (await tooFast(env, who.id)) return reply(SLOW_DOWN);
      const message = data.resolved?.messages?.[data.target_id];
      return deferred(() => aboutReply(env, message), true);
    }

    switch (data.name) {
      case "help":
        return reply(helpReply(canEdit(tier(interaction.member, env))));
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
      case "ask": {
        const question = String(option(data, "question") || "").trim();
        if (!question) return reply(notice("Ask me something", "Try `/ask how do I start contributing?`"));
        if (await tooFast(env, who.id)) return reply(SLOW_DOWN);
        return deferred(() => askReply(env, question), Boolean(option(data, "private")));
      }
      case "issue": {
        const project = String(option(data, "project") || "");
        if (!PROJECTS[project]) return reply(notice("Unknown project", "Pick one from the list.", COLOR.down));
        if (await tooFast(env, who.id)) return reply(SLOW_DOWN);
        return json({ type: 9, data: issueModal(project) });
      }
      case "gh": {
        const t = tier(interaction.member, env);
        if (!canEdit(t)) return reply(STAFF_ONLY);
        const sub = (data.options || [])[0]?.name as string;
        const project = String(option(data, "project") || "");
        const repo = PROJECTS[project];
        const number = Number(option(data, "number"));
        if (!repo || !Number.isInteger(number) || number < 1) return reply(notice("Check the target", "Pick a project and an issue or PR number.", COLOR.down));
        if (sub === "describe") {
          // Open a form pre-filled with the current description (left empty if GitHub is slow).
          let current = "";
          try {
            const issue = await Promise.race([
              gh(env, "GET", `/repos/${env.GITHUB_ORG}/${repo}/issues/${number}`),
              new Promise<never>((_, no) => setTimeout(() => no(new Error("slow")), 1500)),
            ]);
            current = String(issue.body || "");
          } catch {
            current = "";
          }
          return json({ type: 9, data: {
            custom_id: `gh-describe:${project}:${number}`,
            title: clip(`Description of ${repo}#${number}`, 45),
            components: [{ type: 1, components: [{ type: 4, custom_id: "body", label: "Description (replaces the current one)", style: 2, max_length: 4000, required: false, value: clip(current, 4000) }] }],
          } });
        }
        const opts = { text: option(data, "text"), labels: option(data, "labels"), action: option(data, "action"), reason: option(data, "reason"), login: option(data, "login") };
        return deferred(async () => {
          const result = await staffAction(env, sub, repo, number, opts, who.name);
          await audit(env, who, t, result.done, result.url);
          return { embeds: [card({ title: `✅ ${clip(result.done, 250)}`, url: result.url, color: COLOR.ok })], components: buttons(["Open on GitHub", result.url, "🐙"]) };
        }, true);
      }
      default:
        return reply({ ...helpReply(), content: "I don't know that command yet. Here's what I can do:" });
    }
  },
};
