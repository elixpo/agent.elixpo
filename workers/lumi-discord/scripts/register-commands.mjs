// Registers Lumi's slash commands in the Elixpo server (guild commands update instantly).
// Usage: DISCORD_BOT_TOKEN=... DISCORD_APPLICATION_ID=... node scripts/register-commands.mjs
// Optional: DISCORD_GUILD_ID (defaults to the Elixpo server). Reads no files and prints no secrets.

const token = process.env.DISCORD_BOT_TOKEN;
const app = process.env.DISCORD_APPLICATION_ID;
const guild = process.env.DISCORD_GUILD_ID || "1582072918311960668";
if (!token || !app) {
  console.error("Set DISCORD_BOT_TOKEN and DISCORD_APPLICATION_ID.");
  process.exit(1);
}

const projects = ["crumb", "lixblogs", "lixsketch", "falera", "accounts", "mails", "elixpo", "agent", "status", "gsoc"];
const choices = projects.map((p) => ({ name: p, value: p }));

const target = (extra = []) => [
  { type: 3, name: "project", description: "Which project", required: true, choices },
  { type: 4, name: "number", description: "Issue or pull request number", required: true, min_value: 1 },
  ...extra,
];
const MANAGE_MESSAGES = String(1 << 13); // hides /gh from everyone without it; Lumi still checks the role itself

const commands = [
  { name: "help", description: "What Lumi can do" },
  {
    name: "ask",
    description: "Ask Lumi anything about Elixpo, its projects or GSoC 2027",
    options: [
      { type: 3, name: "question", description: "Your question", required: true, max_length: 1500 },
      { type: 5, name: "private", description: "Only you see the answer", required: false },
    ],
  },
  { type: 3, name: "Ask Lumi" }, // message command: right-click a message → Apps → Ask Lumi
  { name: "status", description: "Health of Elixpo services, from status.elixpo.com" },
  {
    name: "warmups",
    description: "Open, unassigned warm-up issues",
    options: [{ type: 3, name: "project", description: "Only this project", required: false, choices }],
  },
  {
    name: "changelog",
    description: "Recently merged pull requests in a project",
    options: [{ type: 3, name: "project", description: "Which project", required: true, choices }],
  },
  { name: "ideas", description: "Elixpo's GSoC 2027 project ideas" },
  { name: "links", description: "Elixpo's important links" },
  {
    name: "issue",
    description: "Describe a bug or idea; Lumi drafts a GitHub issue and opens it once you confirm",
    options: [{ type: 3, name: "project", description: "Which project", required: true, choices }],
  },
  {
    name: "gh",
    description: "Mentors and admins: change an issue or pull request",
    default_member_permissions: MANAGE_MESSAGES,
    options: [
      { type: 1, name: "title", description: "Rename an issue or PR", options: target([{ type: 3, name: "text", description: "New title", required: true, max_length: 256 }]) },
      { type: 1, name: "describe", description: "Edit the description (opens a form)", options: target() },
      { type: 1, name: "comment", description: "Comment as Lumi, signed with your name", options: target([{ type: 3, name: "text", description: "Comment", required: true, max_length: 2000 }]) },
      {
        type: 1, name: "label", description: "Add or remove labels", options: target([
          { type: 3, name: "action", description: "Add or remove", required: true, choices: [{ name: "add", value: "add" }, { name: "remove", value: "remove" }] },
          { type: 3, name: "labels", description: "Comma-separated label names", required: true, max_length: 300 },
        ]),
      },
      { type: 1, name: "assign", description: "Assign someone", options: target([{ type: 3, name: "login", description: "GitHub username", required: true, max_length: 39 }]) },
      {
        type: 1, name: "close", description: "Close an issue or PR", options: target([
          { type: 3, name: "reason", description: "Why", required: false, choices: [{ name: "completed", value: "completed" }, { name: "not planned", value: "not_planned" }] },
        ]),
      },
      { type: 1, name: "reopen", description: "Reopen an issue or PR", options: target() },
    ],
  },
];

const res = await fetch(`https://discord.com/api/v10/applications/${app}/guilds/${guild}/commands`, {
  method: "PUT",
  headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
  body: JSON.stringify(commands),
});
const text = await res.text();
if (!res.ok) {
  console.error(`Discord answered ${res.status}: ${text.slice(0, 400)}`);
  process.exit(1);
}
console.log(`Registered ${JSON.parse(text).length} commands: ${commands.map((c) => (c.type === 3 ? `"${c.name}"` : "/" + c.name)).join(" ")}`);
