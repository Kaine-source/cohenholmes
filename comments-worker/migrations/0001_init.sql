CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  post_path TEXT NOT NULL,
  name TEXT,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  ip_hash TEXT NOT NULL,
  ip_hash_created_at INTEGER NOT NULL,
  CHECK (status IN ('pending', 'approved', 'rejected')),
  CHECK (length(name) <= 60),
  CHECK (length(message) <= 1500 AND length(message) > 0)
);

CREATE INDEX idx_comments_post_status ON comments (post_path, status, created_at);
CREATE INDEX idx_comments_rate_limit ON comments (ip_hash, created_at);
