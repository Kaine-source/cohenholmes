import type { CommentRow, Env, PublicComment } from './types.ts';

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_POSTS = 3;

export async function getApprovedComments(env: Env, postPath: string): Promise<PublicComment[]> {
  const { results } = await env.DB.prepare(
    'SELECT id, name, message, created_at FROM comments WHERE post_path = ? AND status = ? ORDER BY created_at ASC'
  )
    .bind(postPath, 'approved')
    .all<PublicComment>();
  return results;
}

// The rate-limit check and the insert are a single SQL statement, not a separate
// SELECT COUNT followed by an INSERT — D1 serialises writes to one database, so an
// atomic "insert only if the count is still under the limit" statement can't be
// raced by concurrent requests the way two separate round-trips could be.
export async function tryInsertComment(
  env: Env,
  params: { postPath: string; name: string | null; message: string; ipHash: string }
): Promise<{ id: string } | null> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const since = now - RATE_LIMIT_WINDOW_MS;
  const result = await env.DB.prepare(
    `INSERT INTO comments (id, post_path, name, message, created_at, status, ip_hash, ip_hash_created_at)
     SELECT ?, ?, ?, ?, ?, 'pending', ?, ?
     WHERE (SELECT COUNT(*) FROM comments WHERE ip_hash = ? AND created_at > ?) < ?`
  )
    .bind(id, params.postPath, params.name, params.message, now, params.ipHash, now, params.ipHash, since, RATE_LIMIT_MAX_POSTS)
    .run();
  return (result.meta.changes ?? 0) > 0 ? { id } : null;
}

export async function getPendingCount(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) as count FROM comments WHERE status = 'pending'").first<{
    count: number;
  }>();
  return row?.count ?? 0;
}

export async function listPendingComments(env: Env): Promise<CommentRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM comments WHERE status = 'pending' ORDER BY created_at ASC")
    .all<CommentRow>();
  return results;
}

const RETENTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// Run daily (see the `scheduled` export in index.ts). The IP hash is only ever
// needed for the 10-minute rate-limit window, so there's no reason to keep it
// once a comment is 30 days old — clearing it to '' (rather than requiring a
// schema change to allow NULL) satisfies the NOT NULL constraint. Rejected
// comments older than 30 days are deleted outright; approved and still-pending
// ones are left alone.
export async function runRetentionCleanup(env: Env): Promise<void> {
  const cutoff = Date.now() - RETENTION_WINDOW_MS;
  await env.DB.batch([
    env.DB.prepare("UPDATE comments SET ip_hash = '' WHERE ip_hash_created_at < ? AND ip_hash != ''").bind(cutoff),
    env.DB.prepare("DELETE FROM comments WHERE status = 'rejected' AND created_at < ?").bind(cutoff),
  ]);
}

export async function setCommentStatus(
  env: Env,
  id: string,
  status: 'approved' | 'rejected'
): Promise<boolean> {
  const result = await env.DB.prepare("UPDATE comments SET status = ? WHERE id = ? AND status = 'pending'")
    .bind(status, id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}
