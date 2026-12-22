/**
 * What Lumi may do on GitHub, and for whom.
 *
 * - Everyone: open a new issue (Lumi drafts it, the member confirms it).
 * - Mentors and admins: also edit any issue or pull request (title, description, labels,
 *   assignees), comment, close and reopen.
 *
 * The tier comes from the member's Discord roles and permissions, never from what a message says.
 * Lumi never writes code or opens pull requests. Every action is logged to #mod-log.
 */

import type { Env, Json } from "./env.ts";
import { COLOR, UA, card, clip } from "./ui.ts";

export type Tier = "admin" | "mentor" | "member";

const ADMINISTRATOR = 8n;

export function tier(member: Json | undefined, env: Env): Tier {
  let perms = 0n;
  try {
    perms = BigInt(member?.permissions ?? "0");
  } catch {
    perms = 0n;
  }
  if (perms & ADMINISTRATOR) return "admin";
  const staff = (env.STAFF_ROLE_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if ((member?.roles || []).some((r: string) => staff.includes(r))) return "mentor";
  return "member";
}

export const canEdit = (t: Tier) => t === "admin" || t === "mentor";

/** Stops text from Discord pinging people on GitHub ("@name" becomes "@\u200bname"). */
export const neutralise = (text: string) => text.replace(/@(?=[A-Za-z0-9])/g, "@\u200b");

/** Who asked, for attribution lines and the audit log. */
export function asker(interaction: Json): { id: string; name: string } {
  const user = interaction.member?.user || interaction.user || {};
  return { id: String(user.id || "?"), name: String(user.global_name || user.username || "someone") };
}

export async function gh(env: Env, method: string, path: string, body?: unknown): Promise<Json> {
  if (!env.GITHUB_WRITE_TOKEN) throw new Error("GitHub write access isn't set up yet");
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.GITHUB_WRITE_TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": UA,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json()).message || "";
    } catch {
      detail = "";
    }
    throw new Error(`GitHub answered ${res.status}${detail ? `: ${clip(detail, 120)}` : ""}`);
  }
  return res.status === 204 ? {} : res.json();
}

export async function createIssue(env: Env, repo: string, title: string, body: string, who: string): Promise<Json> {
  const footer = `\n\n---\n<sub>Opened from the Elixpo Discord by **${neutralise(who)}** through Lumi.</sub>`;
  return gh(env, "POST", `/repos/${env.GITHUB_ORG}/${repo}/issues`, {
    title: neutralise(title),
    body: neutralise(body) + footer,
  });
}

export interface Result {
  done: string; // what happened, one line
  url: string;
}

/** Runs one /gh subcommand. The caller has already checked the tier. */
export async function staffAction(env: Env, sub: string, repo: string, number: number, opts: Json, who: string): Promise<Result> {
  const base = `/repos/${env.GITHUB_ORG}/${repo}/issues/${number}`;
  const url = `https://github.com/${env.GITHUB_ORG}/${repo}/issues/${number}`;
  const ref = `${repo}#${number}`;
  switch (sub) {
    case "title": {
      const title = clip(String(opts.text || "").trim(), 256);
      if (!title) throw new Error("the new title is empty");
      await gh(env, "PATCH", base, { title });
      return { done: `Renamed ${ref} to “${title}”`, url };
    }
    case "describe": {
      await gh(env, "PATCH", base, { body: String(opts.text || "") });
      return { done: `Updated the description of ${ref}`, url };
    }
    case "comment": {
      const text = String(opts.text || "").trim();
      if (!text) throw new Error("the comment is empty");
      const sign = `\n\n<sub>— ${neutralise(who)}, through Lumi on Discord</sub>`;
      const c = await gh(env, "POST", `${base}/comments`, { body: text + sign }); // staff may @mention on purpose
      return { done: `Commented on ${ref}`, url: c.html_url || url };
    }
    case "label": {
      const names = String(opts.labels || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 10);
      if (!names.length) throw new Error("no labels given");
      if (opts.action === "remove") {
        for (const n of names) await gh(env, "DELETE", `${base}/labels/${encodeURIComponent(n)}`);
        return { done: `Removed ${names.map((n) => `\`${n}\``).join(", ")} from ${ref}`, url };
      }
      await gh(env, "POST", `${base}/labels`, { labels: names });
      return { done: `Added ${names.map((n) => `\`${n}\``).join(", ")} to ${ref}`, url };
    }
    case "assign": {
      const login = String(opts.login || "").replace(/^@/, "").trim();
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new Error("that isn't a GitHub username");
      await gh(env, "POST", `${base}/assignees`, { assignees: [login] });
      return { done: `Assigned ${ref} to @${login}`, url };
    }
    case "close": {
      const reason = opts.reason === "not_planned" ? "not_planned" : "completed";
      await gh(env, "PATCH", base, { state: "closed", state_reason: reason });
      return { done: `Closed ${ref} (${reason === "not_planned" ? "not planned" : "completed"})`, url };
    }
    case "reopen": {
      await gh(env, "PATCH", base, { state: "open" });
      return { done: `Reopened ${ref}`, url };
    }
    default:
      throw new Error(`unknown action ${sub}`);
  }
}

/** One line in #mod-log through the Lumi Audit webhook. Never fails the action; the URL is never logged. */
export async function audit(env: Env, who: { id: string; name: string }, t: Tier, done: string, url: string): Promise<void> {
  if (!env.AUDIT_WEBHOOK) return;
  try {
    await fetch(env.AUDIT_WEBHOOK, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [card({
          title: clip(done, 256), url, color: COLOR.info,
          description: `Asked by <@${who.id}> (${who.name}, ${t}).`,
          footer: "Lumi audit log",
        })],
      }),
    });
  } catch {
    // the audit line is best effort
  }
}
