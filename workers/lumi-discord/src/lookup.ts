/**
 * Read-only GitHub lookups Lumi can run while answering: anyone may ask, nothing changes,
 * so they run at once with no confirmation. Only public Elixpo pull requests and issues are searched.
 */

import type { Env, Json } from "./env.ts";
import { PROJECTS } from "./data.ts";
import { REPOS } from "./repos.ts";
import { KNOWLEDGE, type Knowledge, checkKnowledge, runKnowledge } from "./knowledge.ts";
import { member } from "./team.ts";
import { UA, clip } from "./ui.ts";

export const LOOKUPS: Record<string, string> = {
  find_prs:
    'find_prs {"author","repo","state","days"}: look up Elixpo pull requests (read only; it runs at once and you get the results before you answer). author: a GitHub username or a team first name; repo: optional; state: "merged" (default) or "open"; days: 1 to 90 (default 14).',
  find_issues:
    'find_issues {"repo","label","unassigned"}: look up open Elixpo issues someone could pick up (read only; it runs at once and you get the results before you answer). repo: optional, for example "sketch.elixpo" (all of Elixpo when missing); label: optional, for example "good first issue" or "warm-up"; unassigned: true by default, set false to include assigned issues.',
  ...KNOWLEDGE,
  my_queue:
    'my_queue {"user"}: everything open on someone\'s plate across Elixpo: pull requests they opened, pull requests waiting for their review, and pull requests and issues assigned to them (read only; runs at once). user: a GitHub username, a team name, or "me" for the person asking.',
};

export const MAX_LOOKUPS = 4; // per round
const KNOWN = new Set(REPOS.map(([name]) => name));

export interface Lookup {
  tool: "find_prs";
  author?: string;
  repo?: string;
  state: "merged" | "open";
  days: number;
}

export interface Issues {
  tool: "find_issues";
  repo?: string;
  label?: string;
  unassigned: boolean;
}

export interface Queue {
  tool: "my_queue";
  user: string;
}

const GH_USER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const ISSUE_LABEL = /^[A-Za-z0-9][A-Za-z0-9 -]*$/;
const REPO_ALIASES: Record<string, string> = {
  sketch: "sketch.elixpo",
  blogs: "blogs.elixpo",
};

function resolveRepo(raw: unknown): { repo: string } | { error: string } {
  const named = String(raw || "").replace(/^elixpo\//, "").trim();
  const key = named.toLowerCase();
  const repo = named ? PROJECTS[key] || REPO_ALIASES[key] || named : "";
  if (repo && !KNOWN.has(repo)) return { error: `I don't know a public Elixpo repository called "${clip(repo, 40)}".` };
  return { repo };
}

export function isLookup(raw: Json): boolean {
  return String(raw?.tool || "") in LOOKUPS;
}

/** Validates a planned lookup; returns a reason string when it can't run. `me` is the asker's GitHub username, if known. */
export function checkLookup(raw: Json, me = ""): Lookup | Issues | Queue | Knowledge | string {
  if (String(raw?.tool || "") in KNOWLEDGE) return checkKnowledge(raw);
  if (raw?.tool === "my_queue") {
    const asked = String(raw?.user || "me").replace(/^@/, "").trim();
    const user = /^(me|myself|mine|i)$/i.test(asked) ? me : member(asked)?.github || asked;
    if (!user) return "I don't know your GitHub username yet; tell me which one it is.";
    if (!GH_USER.test(user)) return `"${clip(asked, 40)}" isn't a GitHub username.`;
    return { tool: "my_queue", user };
  }
  if (raw?.tool === "find_issues") {
    const r = resolveRepo(raw?.repo);
    if ("error" in r) return r.error;
    const label = String(raw?.label || "").trim();
    if (label && (label.length > 50 || !ISSUE_LABEL.test(label))) {
      return `"${clip(label, 40)}" isn't a valid issue label.`;
    }
    const unassigned = raw?.unassigned !== false && raw?.unassigned !== "false";
    return { tool: "find_issues", repo: r.repo || undefined, label: label || undefined, unassigned };
  }
  const who = String(raw?.author || "").replace(/^@/, "").trim();
  const author = /^(me|myself|mine|i)$/i.test(who) ? me : member(who)?.github || who;
  if (/^(me|myself|mine|i)$/i.test(who) && !me) return "I don't know your GitHub username yet; tell me which one it is.";
  if (author && !GH_USER.test(author)) return `"${clip(who, 40)}" isn't a GitHub username.`;
  const r = resolveRepo(raw?.repo);
  if ("error" in r) return r.error;
  const repo = r.repo;
  if (!author && !repo) return "Tell me whose pull requests, or which repository.";
  const state = raw?.state === "open" ? "open" : "merged";
  const days = Math.min(90, Math.max(1, Math.round(Number(raw?.days) || 14)));
  return { tool: "find_prs", author: author || undefined, repo: repo || undefined, state, days };
}

function since(days: number, now = Date.now()): string {
  return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

export function searchQuery(l: Lookup, now = Date.now()): string {
  const parts = ["is:pr", l.repo ? `repo:elixpo/${l.repo}` : "org:elixpo"];
  if (l.author) parts.push(`author:${l.author}`);
  parts.push(l.state === "merged" ? `is:merged merged:>=${since(l.days, now)}` : `is:open created:>=${since(l.days, now)}`);
  return parts.join(" ");
}

export function issueQuery(l: Issues): string {
  const parts = ["is:issue", "is:open", l.repo ? `repo:elixpo/${l.repo}` : "org:elixpo"];
  if (l.label) parts.push(`label:"${l.label}"`);
  if (l.unassigned) parts.push("no:assignee");
  return parts.join(" ");
}

/** The searches behind my_queue: each with a heading for the model. */
export function queueQueries(user: string): [string, string][] {
  return [
    [`Open PRs ${user} opened`, `is:pr is:open org:elixpo author:${user}`],
    [`Open PRs waiting for ${user}'s review`, `is:pr is:open org:elixpo review-requested:${user}`],
    [`Open PRs and issues assigned to ${user}`, `is:open org:elixpo assignee:${user}`],
  ];
}

/** Runs one lookup and returns plain lines for the model (never throws). */
export async function runLookup(env: Env, l: Lookup | Issues | Queue | Knowledge, now = Date.now()): Promise<string> {
  if (l.tool === "read" || l.tool === "ls" || l.tool === "search_code" || l.tool === "web") return runKnowledge(env, l);
  if (l.tool === "my_queue") {
    const parts = await Promise.all(queueQueries(l.user).map(([head, q]) => search(env, q, head, "updated")));
    return parts.join("\n\n");
  }
  if (l.tool === "find_issues") {
    const head = `open${l.unassigned ? " unassigned" : ""} issues${l.label ? ` labelled "${l.label}"` : ""}${l.repo ? ` in ${l.repo}` : ""}`;
    return search(env, issueQuery(l), head, "updated");
  }
  const head = `${l.state} PRs${l.author ? ` by ${l.author}` : ""}${l.repo ? ` in ${l.repo}` : ""} in the last ${l.days} days`;
  return search(env, searchQuery(l, now), head, l.state === "merged" ? "merged" : "created");
}

type SearchCache = Pick<Cache, "match" | "put">;

/** One GitHub issue search over public Elixpo; null when GitHub didn't answer. */
export async function searchItems(
  env: Env, q: string, n = 10, sort = "updated",
  cache: SearchCache | undefined = typeof caches === "undefined" ? undefined : caches.default,
): Promise<{ items: Json[]; total: number } | null> {
  const url = `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=${n}`;
  try {
    const hit = await cache?.match(url);
    if (hit?.ok) return await hit.json();
  } catch {
    // Cache misses and unreadable entries both fall through to GitHub.
  }

  try {
    const res = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": UA,
        ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Json;
    const items: Json[] = Array.isArray(data.items) ? data.items : [];
    const result = { items, total: Number(data.total_count) || items.length };
    if (cache && Array.isArray(data.items) && !data.incomplete_results) {
      // Store just the parsed result, without GitHub headers or credentials.
      const entry = Response.json(result, { headers: { "Cache-Control": "max-age=120" } });
      await cache.put(url, entry).catch(() => {}); // A cache failure must not discard a good answer.
    }
    return result;
  } catch {
    return null;
  }
}

/** "sketch.elixpo" from an item's repository_url. */
export const repoOf = (it: Json) => String(it.repository_url || "").split("/").pop() || "";

async function search(env: Env, q: string, head: string, date: "merged" | "created" | "updated"): Promise<string> {
  const found = await searchItems(env, q);
  if (!found) return `${head}: GitHub didn't answer.`;
  const { items, total } = found;
  if (!items.length) return `${head}: none.`;
  const lines = items.map((it) => {
    const when = String((date === "merged" ? it.pull_request?.merged_at : date === "created" ? it.created_at : it.updated_at) || it.closed_at || "").slice(0, 10);
    const kind = it.pull_request ? "" : "issue ";
    return `- ${kind}${repoOf(it)}#${it.number} ${clip(String(it.title || ""), 90)} (${date} ${when}) ${it.html_url}`;
  });
  const more = total > items.length ? `\n(${total} in total; showing the latest ${items.length})` : "";
  return `${head}:\n${lines.join("\n")}${more}`;
}
