export interface Env {
  DB: D1Database;
  // Non-secret config, set in wrangler.toml.
  ALLOWED_ORIGIN: string;
  ACCESS_TEAM_DOMAIN: string; // e.g. "yourteam.cloudflareaccess.com"
  ACCESS_AUD: string; // the Access application's Audience (AUD) tag
  ADMIN_EMAIL: string; // the only email Access/admin actions are allowed for
  // Secrets, set via `wrangler secret put`.
  TURNSTILE_SECRET_KEY: string;
  IP_HASH_SECRET: string;
  PI_BEARER_TOKEN: string;
}

export interface CommentRow {
  id: string;
  post_path: string;
  name: string | null;
  message: string;
  created_at: number;
  status: 'pending' | 'approved' | 'rejected';
  ip_hash: string;
  ip_hash_created_at: number;
}

export interface PublicComment {
  id: string;
  name: string | null;
  message: string;
  created_at: number;
}
