export interface Env {
  DISCORD_PUBLIC_KEY: string;
  GITHUB_ORG: string;
  STATUS_FEED: string;
  GSOC_SITE: string;
  GITHUB_TOKEN?: string; // optional, read-only: raises the GitHub rate limit; needs no scopes
  GITHUB_WRITE_TOKEN?: string; // issues and pull requests: write, for the actions /ask plans
  DISCORD_BOT_TOKEN?: string; // lets /ask open a thread for its answer; without it Lumi answers in place
  POLLINATIONS_KEY?: string; // text model for /ask and "Ask Lumi"
  STAFF_ROLE_IDS?: string; // comma-separated role ids that may change existing issues and PRs; Administrators always can
  ADMIN_ROLE_IDS?: string; // comma-separated admin role ids, for chat messages (which carry roles, not permissions)
  GATEWAY?: { idFromName(name: string): unknown; get(id: unknown): { fetch(input: string): Promise<Response> } }; // Durable Object
  DIGEST?: { idFromName(name: string): unknown; get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> } }; // digest subscriptions
  TEXT_MODEL?: string; // defaults to openai/gpt-5.4-nano
  LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> }; // Workers rate-limit binding
  CRUMB_DISCORD_BOT_TOKEN?: string; // the public Crumb bot's token; its gateway instance stays off without it
  CRUMB_BOT?: { dispatch(event: GatewayEvent): Promise<unknown> }; // service binding: crumb-discord, entrypoint GatewayEvents
}

/** What the "crumb" gateway instance hands to the crumb-discord Worker, one call per Discord event. */
export interface GatewayEvent {
  bot: "crumb";
  t: string; // READY, MESSAGE_CREATE, GUILD_CREATE or GUILD_DELETE
  d: Record<string, any>; // the event's data as Discord sent it; for READY only { user_id }
  me: string; // the bot's own user id ("" before the first READY)
}

export type Json = Record<string, any>;
