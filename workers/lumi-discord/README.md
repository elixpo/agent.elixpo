# Lumi: Elixpo's Discord bot

Lumi runs as a Cloudflare Worker. Discord sends every slash command, button press and form to the Worker, so nothing stays running and Lumi costs nothing while idle. Lumi only writes text; she never makes images.

## What she does

| Command | Who | What happens |
|---|---|---|
| `/ask <question> [private]` | Everyone | Lumi answers from Elixpo's context. The answer is public unless `private` is set. |
| Right-click a message → Apps → **Ask Lumi** | Everyone | Lumi explains or answers that message. Only the person who asked sees the reply. |
| `/status` | Everyone | Health and 24-hour uptime of every service on status.elixpo.com |
| `/warmups [project]` | Everyone | Open, unassigned `warm-up` issues |
| `/changelog <project>` | Everyone | The latest merged pull requests in a project |
| `/ideas` | Everyone | The GSoC 2027 ideas, with hours, level and mentors |
| `/links` | Everyone | Elixpo's important links |
| `/issue <project>` | Everyone | 1. A form asks what the problem or idea is. 2. Lumi drafts a clear issue and shows it privately. 3. The member confirms. 4. Lumi opens the issue and posts its number in the channel. |
| `/gh title\|describe\|comment\|label\|assign\|close\|reopen` | Mentors and admins | Changes any issue or pull request in a project. |
| `/help` | Everyone | All of the above, shown only to the person who asked. Mentors and admins also see `/gh`. |

### Who can do what on GitHub

- **Admins:** anyone with Discord's Administrator permission.
- **Mentors:** anyone with a role listed in `STAFF_ROLE_IDS` in `wrangler.jsonc` (currently Maintainer and GSoC Mentor).
- **Everyone else** can only open new issues.

Lumi checks the person's Discord roles on every request, including button presses and form submissions. What a message claims doesn't count. Discord also hides `/gh` from members without Manage Messages.

Every GitHub action is logged in `#mod-log` through the **Lumi Audit** webhook, with who asked and a link. Lumi never writes code and never opens pull requests.

Issues opened through `/issue` end with "Opened from the Elixpo Discord by *name* through Lumi". Lumi changes `@name` mentions in them so they don't notify people on GitHub.

### Cost

- **Text model:** `/ask`, Ask Lumi and the `/issue` draft each make one call to `openai/gpt-5.4-nano` through Pollinations. A call costs about 0.0004 pollen.
- **Rate limit:** each person can use those commands 5 times a minute.
- **Everything else** is a Cloudflare free-tier Worker plus public APIs.
- **If the model is down,** `/issue` uses the member's own words as the draft.

### What Lumi knows

- [`src/context.ts`](src/context.ts) holds the facts: GSoC 2027, how to contribute and this server's channels.
- [`src/repos.ts`](src/repos.ts) lists every public Elixpo repository. Rebuild it when repositories change:
  `GITHUB_TOKEN=$(gh auth token) node scripts/build-context.mjs`
- Keep the context short: all of it is sent with every question.

## The feeds

The feeds don't go through this Worker. They post through channel webhooks:
- `#status` and `#infra-alerts` come from `scripts/lumi_status_watch.py` in elixpo/status.elixpo.
- `#pr-updates` comes from the merge-memory job in this repo (every merged PR).
- `#announcements` gets the curated news posts (`agents/news`) through the **Lumi News** webhook.

The server itself is built by [`discord/setup_discord.py`](../../discord/README.md): roles (including Lumi's), channels, permissions, pinned posts, onboarding and webhooks.

## Set up

1. **Deploy:** push to `main`, which runs `.github/workflows/deploy-lumi.yml`. To deploy by hand, run `npx wrangler deploy` in this folder.
2. **Secrets:** add each one with `npx wrangler secret put <NAME>`. Every secret except the first is optional; a feature whose secret is missing says so instead of failing.

   | Secret | For |
   |---|---|
   | `DISCORD_PUBLIC_KEY` | Required. Discord Developer Portal → General Information → Public Key. |
   | `POLLINATIONS_KEY` | `/ask`, Ask Lumi and the issue drafts |
   | `GITHUB_WRITE_TOKEN` | `/issue` and `/gh`. A fine-grained token for the elixpo organisation with Issues and Pull requests set to read and write. Nothing else. |
   | `AUDIT_WEBHOOK` | The Lumi Audit webhook URL from `~/.config/elixpo-discord/webhooks.json` (the `mod-log` entry) |
   | `GITHUB_TOKEN` | A token with no scopes, for a higher GitHub read limit |

3. **Interactions endpoint:** in the Developer Portal, set **Interactions Endpoint URL** to the Worker URL (`https://lumi-discord.<account>.workers.dev`).
4. **Register the commands:**
   `DISCORD_BOT_TOKEN=... DISCORD_APPLICATION_ID=... node scripts/register-commands.mjs`

To add a command:
1. Add it to `scripts/register-commands.mjs` and to `src/index.ts`.
2. Add a test.
3. Deploy and register again.

## Code

| File | Holds |
|---|---|
| `src/index.ts` | Signature check, routing, and the read-only replies |
| `src/ai.ts` | `/ask`, Ask Lumi and issue drafts |
| `src/github.ts` | Permission tiers, GitHub actions and the audit log |
| `src/ui.ts` | Cards, buttons and notices |
| `src/data.ts` | Projects and ideas |

## Tests

Run `npm test` in this folder. It uses Node's built-in test runner, needs Node 22.18 or newer (which runs the TypeScript directly) and installs nothing.

The tests mock `fetch` and sign requests with a throwaway key, so they need no Discord account and no keys. They cover:
- the signature check;
- cards and buttons;
- `/status`;
- `/ask` and Ask Lumi;
- the whole `/issue` flow;
- `/gh` permissions;
- the audit log.
