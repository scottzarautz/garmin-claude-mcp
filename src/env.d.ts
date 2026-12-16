// Bindings and secrets this Worker expects. Secrets are set with
// `wrangler secret put`, so they do not appear in wrangler.jsonc and
// `wrangler types` cannot generate them.
declare namespace Cloudflare {
  interface Env {
    OAUTH_KV: KVNamespace;
    DB: D1Database;
    AI?: any;
    MCP_OBJECT: DurableObjectNamespace;
    INTERVALS_API_KEY: string;
    INTERVALS_ATHLETE_ID: string;
    MCP_PASSWORD: string;
    GARMIN_EMAIL?: string;
    GARMIN_PASSWORD?: string;
    VAPID_PUBLIC_KEY?: string;
    VAPID_PRIVATE_JWK?: string;
    VAPID_SUBJECT?: string;
    PUSH_TIMEZONE?: string;
  }
}

interface Env extends Cloudflare.Env {}
