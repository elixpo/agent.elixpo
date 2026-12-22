# Elixpo Discord server setup

`setup_discord.py` builds the Elixpo Discord server through the bot API. It sets up roles, categories, channels, permissions, pinned posts, forums, AutoMod, onboarding, webhooks and emojis. It uses only the Python standard library; Pillow is optional and is used for the generated images.

Server invite: https://discord.gg/j22vEqEy4b (never expires).

Lumi's slash commands live in [`workers/lumi-discord`](../workers/lumi-discord). The feeds are separate and post through channel webhooks:
- `#status` and `#infra-alerts` come from the status watcher in elixpo/status.elixpo.
- `#pr-updates` comes from the merge-memory job in this repo.

## Run it

```sh
python3 discord/setup_discord.py              # dry run (default): reads the server and prints every change
DRY_RUN=0 python3 discord/setup_discord.py    # applies the changes
./discord/run.sh                              # full clean-up (FINAL=1, DRY_RUN=0) with a timestamped log
```

It is safe to re-run. Channels are matched by their plain words, ignoring emoji and punctuation, so they are renamed or moved instead of duplicated.

| Variable | Effect |
|---|---|
| `DRY_RUN=0` | Applies the changes. Without it, the script only prints them. |
| `FINAL=1` | Keeps one copy of every planned channel and deletes everything else that is not in the plan, even channels with posts. |
| `ONBOARDING=0` | Turns onboarding off. |
| `DISCORD_STYLE` | Channel-name style: `pollinations` (default), `frame`, `dots`, `arrow` or `line`. |
| `GSOC_PUBLIC` | Folder with `icon-512.png` and `og-image.png`. Default: `~/gsoc/elixpo/public`, a clone of elixpo/gsoc. |
| `ELIXPO_PROJECTS` | Folder of local Elixpo clones, used for emoji images. Default: `~/elixpo_projects`. |

## Secrets

The script and `run.sh` never print secrets. Never commit them.
- **Bot token:** read from `$DISCORD_BOT_TOKEN` or `~/.config/elixpo-discord/bot-token` (chmod 600). To save it without echoing it:
  `mkdir -p ~/.config/elixpo-discord && read -rs T && printf %s "$T" > ~/.config/elixpo-discord/bot-token && chmod 600 ~/.config/elixpo-discord/bot-token; unset T`
- **Webhook URLs:** the Lumi Status, Lumi Deploys, Lumi Alerts and Lumi Changelog webhooks are saved to `~/.config/elixpo-discord/webhooks.json` (chmod 600).
- **Emoji codes:** saved to `~/.config/elixpo-discord/emojis.json`.

The bot needs Administrator. Invite it with:

`https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot&permissions=8`

## Layout

Each category is a `━━ … ━━` divider:

| Category | Who sees it |
|---|---|
| START HERE | Everyone |
| GSOC 2027 | Everyone |
| CORE PROJECTS | Everyone |
| COMMUNITY | Everyone |
| LEARN | Everyone |
| FUN | Everyone |
| BOTS | Everyone |
| VOICE | Everyone |
| INFRA | Admins only. Infra Bot can post in its feeds. |
| MODS | Staff |
| STAFF | Staff |

The access rules live in `ACCESS`:

| Role | Sees |
|---|---|
| Elixpo, Org Admin (Administrator) | Everything, including INFRA, lumi-lab and Admin Lounge |
| Maintainer, GSoC Mentor, Community Manager | Public channels, MODS and STAFF. The mentors channel is for GSoC Mentor and Org Admin only. |
| Contributor, GSoC Applicant, Member, project roles, ping roles | Public channels |
| Infra Bot | Can post in INFRA feeds |

Onboarding asks three questions, and every answer gives a role. All public channels stay visible to everyone.

### Not in the script yet (done by hand, December 2026)

- A Minecraft role, a `#minecraft` channel in COMMUNITY, and the onboarding question "Do you play Minecraft?".
- The live COMMUNITY order: general, dev-talk, help, suggestions, find-an-issue, review-requests, showcase, resources, events, off-topic, memes, minecraft.

Add these to `ROLES`, the COMMUNITY list and the onboarding prompts before the next `FINAL=1` run. Otherwise that run deletes the Minecraft channel.

### A bot can't do these

- Server banner and invite background: these need boosts.
- "Require 2FA for moderator actions": Server Settings → Safety Setup.
- Giving staff roles to people.
