// Exercises the Worker's exported fetch handler directly against a fake D1 binding
// and a stubbed global fetch (for Turnstile siteverify and Access certs) — no
// wrangler/workerd needed, since this Worker uses nothing but Web standard APIs,
// all available natively in Node 22.
import worker from '../src/index.ts';

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

// A fake D1Database recognising only the exact queries db.ts issues — not a SQL
// engine, just enough to exercise each query shape this Worker actually sends.
function createFakeD1() {
  const rows = [];
  const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();

  return {
    prepare(sql) {
      const query = normalize(sql);

      // D1's real statement object exposes all/first/run directly (no bind()
      // required when there are no params) and bind() returns the same shape
      // with args captured — this mirrors both call styles.
      const statementWithArgs = (args) => ({
        bind: (...boundArgs) => statementWithArgs(boundArgs),
        async all() {
          if (query.startsWith('SELECT id, name, message, created_at FROM comments')) {
            const [postPath, status] = args;
            const results = rows
              .filter((r) => r.post_path === postPath && r.status === status)
              .sort((a, b) => a.created_at - b.created_at)
              .map(({ id, name, message, created_at }) => ({ id, name, message, created_at }));
            return { results };
          }
          if (query.startsWith("SELECT * FROM comments WHERE status = 'pending'")) {
            const results = rows.filter((r) => r.status === 'pending').sort((a, b) => a.created_at - b.created_at);
            return { results };
          }
          throw new Error(`Unhandled .all() query: ${query}`);
        },
        async first() {
          if (query.startsWith("SELECT COUNT(*) as count FROM comments WHERE status = 'pending'")) {
            return { count: rows.filter((r) => r.status === 'pending').length };
          }
          throw new Error(`Unhandled .first() query: ${query}`);
        },
        async run() {
          // A real async I/O delay here, so that anything which read a count and then
          // wrote a separate insert (rather than one atomic statement) would race.
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
          if (query.startsWith('INSERT INTO comments (id, post_path, name, message, created_at, status, ip_hash, ip_hash_created_at) SELECT')) {
            const [id, post_path, name, message, created_at, ip_hash, ip_hash_created_at, rateIpHash, since, limit] = args;
            const countInWindow = rows.filter((r) => r.ip_hash === rateIpHash && r.created_at > since).length;
            if (countInWindow >= limit) return { meta: { changes: 0 } };
            rows.push({ id, post_path, name, message, created_at, status: 'pending', ip_hash, ip_hash_created_at });
            return { meta: { changes: 1 } };
          }
          if (query.startsWith('UPDATE comments SET status')) {
            const [status, id] = args;
            const row = rows.find((r) => r.id === id && r.status === 'pending');
            if (row) {
              row.status = status;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          throw new Error(`Unhandled .run() query: ${query}`);
        },
      });

      return statementWithArgs([]);
    },
  };
}

function base64Url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const TEAM_DOMAIN = 'test-team.cloudflareaccess.com';
const ACCESS_AUD = 'test-aud';
const ADMIN_EMAIL = 'kaine.cohen@cohenholmes.co.uk';
const KID = 'test-key-1';

const keyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify']
);
const publicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);

async function signAccessJwt({ email, aud, exp, iss = `https://${TEAM_DOMAIN}` }) {
  const header = base64Url(Buffer.from(JSON.stringify({ alg: 'RS256', kid: KID })));
  const payload = base64Url(Buffer.from(JSON.stringify({ email, aud: [aud], exp, iss })));
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keyPair.privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64Url(Buffer.from(signature))}`;
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.startsWith('https://challenges.cloudflare.com/turnstile/v0/siteverify')) {
    const body = new URLSearchParams(init?.body ?? '');
    const token = body.get('response');
    if (token === 'valid-token') {
      return new Response(JSON.stringify({ success: true, hostname: 'cohenholmes.co.uk' }), { status: 200 });
    }
    if (token === 'wrong-hostname-token') {
      // A token Turnstile considers valid, but issued for a different hostname —
      // exercises the hostname check independently of success/failure.
      return new Response(JSON.stringify({ success: true, hostname: 'not-cohenholmes.co.uk' }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false }), { status: 200 });
  }
  if (url === `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`) {
    return new Response(JSON.stringify({ keys: [{ kid: KID, kty: publicJwk.kty, n: publicJwk.n, e: publicJwk.e }] }), {
      status: 200,
    });
  }
  return realFetch(input, init);
};

const env = {
  DB: createFakeD1(),
  ALLOWED_ORIGIN: 'https://cohenholmes.co.uk',
  ADMIN_EMAIL,
  ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
  ACCESS_AUD,
  TURNSTILE_SECRET_KEY: 'test-secret',
  IP_HASH_SECRET: 'test-ip-secret',
  PI_BEARER_TOKEN: 'test-pi-token',
};

const BASE = 'https://comments.example';

// CORS preflight
const preflight = await worker.fetch(new Request(`${BASE}/api/comments`, { method: 'OPTIONS' }), env);
assert(preflight.headers.get('access-control-allow-origin') === env.ALLOWED_ORIGIN, 'CORS origin header missing/wrong');

// Rejects a post with no valid Turnstile token
const noTurnstile = await worker.fetch(
  new Request(`${BASE}/api/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
    body: JSON.stringify({ path: '/blog/foo/', name: 'Alice', message: 'Hello', turnstileToken: 'wrong-token' }),
  }),
  env
);
assert(noTurnstile.status === 403, `Expected 403 for a bad Turnstile token, got ${noTurnstile.status}`);

// Path validation: only /blog/<slug>/ shapes, and at most 200 characters
const invalidPathPost = await worker.fetch(
  new Request(`${BASE}/api/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '5.5.5.1' },
    body: JSON.stringify({ path: '/not-blog/foo', message: 'Hello', turnstileToken: 'valid-token' }),
  }),
  env
);
assert(invalidPathPost.status === 400, `Expected 400 for a path outside /blog/..., got ${invalidPathPost.status}`);

const tooLongPathPost = await worker.fetch(
  new Request(`${BASE}/api/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '5.5.5.2' },
    body: JSON.stringify({ path: '/blog/' + 'a'.repeat(250), message: 'Hello', turnstileToken: 'valid-token' }),
  }),
  env
);
assert(tooLongPathPost.status === 400, `Expected 400 for a path over 200 characters, got ${tooLongPathPost.status}`);

const invalidPathGet = await worker.fetch(new Request(`${BASE}/api/comments?path=/not-blog/foo`), env);
assert(invalidPathGet.status === 400, `Expected 400 for GET with an invalid path, got ${invalidPathGet.status}`);

// Turnstile hostname check: a token valid for a different hostname must be rejected
// even though Turnstile itself reports success
const wrongHostnamePost = await worker.fetch(
  new Request(`${BASE}/api/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '5.5.5.3' },
    body: JSON.stringify({ path: '/blog/foo/', message: 'Hello', turnstileToken: 'wrong-hostname-token' }),
  }),
  env
);
assert(
  wrongHostnamePost.status === 403,
  `Expected 403 for a Turnstile token issued for the wrong hostname, got ${wrongHostnamePost.status}`
);

// None of the rejected posts above should have inserted anything
const listAfterRejections = await worker.fetch(new Request(`${BASE}/api/comments?path=/blog/foo/`), env);
assert((await listAfterRejections.json()).length === 0, 'Rejected posts must not have inserted any comment');

// Valid post goes in as pending, not yet visible via the public GET
const postOk = await worker.fetch(
  new Request(`${BASE}/api/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
    body: JSON.stringify({ path: '/blog/foo/', name: 'Alice', message: 'Hello there', turnstileToken: 'valid-token' }),
  }),
  env
);
assert(postOk.status === 201, `Expected 201 for a valid comment post, got ${postOk.status}`);

const listBeforeApproval = await worker.fetch(new Request(`${BASE}/api/comments?path=/blog/foo/`), env);
const commentsBeforeApproval = await listBeforeApproval.json();
assert(commentsBeforeApproval.length === 0, 'A pending comment must not appear in the public list yet');

// Rate limiting: 2 more posts from the same IP exhaust the limit (3 total), the 4th is rejected
for (let i = 0; i < 2; i++) {
  const res = await worker.fetch(
    new Request(`${BASE}/api/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
      body: JSON.stringify({ path: '/blog/foo/', message: `Filler ${i}`, turnstileToken: 'valid-token' }),
    }),
    env
  );
  assert(res.status === 201, `Expected post ${i + 2} to succeed, got ${res.status}`);
}
const fourthPost = await worker.fetch(
  new Request(`${BASE}/api/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
    body: JSON.stringify({ path: '/blog/foo/', message: 'One too many', turnstileToken: 'valid-token' }),
  }),
  env
);
assert(fourthPost.status === 429, `Expected the 4th post within 10 minutes to be rate-limited, got ${fourthPost.status}`);

// Rate limiting must hold under genuine concurrency, not just sequential requests —
// the check and the insert are one atomic SQL statement precisely so that 6
// simultaneous submissions from the same IP can't all read "count < 3" before any
// of them have written. Regression test for a real finding from PR review.
const concurrentResults = await Promise.all(
  Array.from({ length: 6 }, (_, i) =>
    worker.fetch(
      new Request(`${BASE}/api/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '9.9.9.9' },
        body: JSON.stringify({ path: '/blog/concurrent/', message: `Concurrent ${i}`, turnstileToken: 'valid-token' }),
      }),
      env
    )
  )
);
const concurrentStatuses = concurrentResults.map((r) => r.status).sort();
const accepted = concurrentStatuses.filter((s) => s === 201).length;
const limited = concurrentStatuses.filter((s) => s === 429).length;
assert(
  accepted === 3 && limited === 3,
  `Expected exactly 3 accepted and 3 rate-limited under concurrency, got statuses: ${concurrentStatuses.join(', ')}`
);

// pending-count: wrong bearer rejected, correct bearer returns the right count
const badBearer = await worker.fetch(
  new Request(`${BASE}/api/comments/pending-count`, { headers: { authorization: 'Bearer wrong' } }),
  env
);
assert(badBearer.status === 401, `Expected 401 for a wrong bearer token, got ${badBearer.status}`);

const goodBearer = await worker.fetch(
  new Request(`${BASE}/api/comments/pending-count`, { headers: { authorization: `Bearer ${env.PI_BEARER_TOKEN}` } }),
  env
);
const pendingCount = await goodBearer.json();
assert(pendingCount.pending === 6, `Expected 6 pending comments (3 from /blog/foo/ + 3 from the concurrency test), got ${pendingCount.pending}`);

// Admin API: no Access JWT rejected
const adminNoAuth = await worker.fetch(new Request(`${BASE}/admin/api/comments`), env);
assert(adminNoAuth.status === 401, `Expected 401 with no Access JWT, got ${adminNoAuth.status}`);

// Admin API: wrong email rejected even with a validly signed JWT
const wrongEmailJwt = await signAccessJwt({ email: 'someone-else@example.com', aud: ACCESS_AUD, exp: Math.floor(Date.now() / 1000) + 300 });
const adminWrongEmail = await worker.fetch(
  new Request(`${BASE}/admin/api/comments`, { headers: { 'cf-access-jwt-assertion': wrongEmailJwt } }),
  env
);
assert(adminWrongEmail.status === 401, `Expected 401 for a JWT with the wrong email, got ${adminWrongEmail.status}`);

// Admin API: wrong issuer and missing expiry rejected, even though both are validly signed
for (const [label, overrides] of [['wrong issuer', { iss: 'https://evil.example' }], ['no exp', { exp: undefined }]]) {
  const badJwt = await signAccessJwt({ email: ADMIN_EMAIL, aud: ACCESS_AUD, exp: Math.floor(Date.now() / 1000) + 300, ...overrides });
  const res = await worker.fetch(
    new Request(`${BASE}/admin/api/comments`, { headers: { 'cf-access-jwt-assertion': badJwt } }),
    env
  );
  assert(res.status === 401, `Expected 401 for a JWT with ${label}, got ${res.status}`);
}

// Admin API: valid JWT lists the pending comments
const adminJwt = await signAccessJwt({ email: ADMIN_EMAIL, aud: ACCESS_AUD, exp: Math.floor(Date.now() / 1000) + 300 });
const adminList = await worker.fetch(
  new Request(`${BASE}/admin/api/comments`, { headers: { 'cf-access-jwt-assertion': adminJwt } }),
  env
);
assert(adminList.status === 200, `Expected 200 listing pending comments, got ${adminList.status}`);
const pending = await adminList.json();
assert(pending.length === 6, `Expected 6 pending comments in the admin list, got ${pending.length}`);

// Admin POSTs must check Origin — Access's cookie rides along automatically, so
// without this a cross-site page could still trigger a moderation action (CSRF).
const toApprove = pending[0].id;
const wrongOrigin = await worker.fetch(
  new Request(`${BASE}/admin/api/comments/${toApprove}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': adminJwt, origin: 'https://evil.example' },
    body: JSON.stringify({ status: 'approved' }),
  }),
  env
);
assert(wrongOrigin.status === 403, `Expected 403 for an admin POST with the wrong Origin, got ${wrongOrigin.status}`);

const missingOrigin = await worker.fetch(
  new Request(`${BASE}/admin/api/comments/${toApprove}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': adminJwt },
    body: JSON.stringify({ status: 'approved' }),
  }),
  env
);
assert(missingOrigin.status === 403, `Expected 403 for an admin POST with no Origin header, got ${missingOrigin.status}`);

// Neither of those should have actually moderated the comment
const stillPending = await worker.fetch(
  new Request(`${BASE}/admin/api/comments`, { headers: { 'cf-access-jwt-assertion': adminJwt } }),
  env
);
assert((await stillPending.json()).length === 6, 'A rejected-origin request must not have moderated the comment');

// Approve one (with the correct Origin this time), then confirm it shows up via the
// public GET and no longer in admin's pending list
const approveRes = await worker.fetch(
  new Request(`${BASE}/admin/api/comments/${toApprove}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': adminJwt, origin: env.ALLOWED_ORIGIN },
    body: JSON.stringify({ status: 'approved' }),
  }),
  env
);
assert(approveRes.status === 200, `Expected 200 approving a comment, got ${approveRes.status}`);

const listAfterApproval = await worker.fetch(new Request(`${BASE}/api/comments?path=/blog/foo/`), env);
const commentsAfterApproval = await listAfterApproval.json();
assert(commentsAfterApproval.length === 1, `Expected 1 approved comment visible publicly, got ${commentsAfterApproval.length}`);

const adminListAfter = await worker.fetch(
  new Request(`${BASE}/admin/api/comments`, { headers: { 'cf-access-jwt-assertion': adminJwt } }),
  env
);
const pendingAfter = await adminListAfter.json();
assert(pendingAfter.length === 5, `Expected 5 still pending after approving one, got ${pendingAfter.length}`);

// Approving the same comment again fails — it's no longer pending
const reapprove = await worker.fetch(
  new Request(`${BASE}/admin/api/comments/${toApprove}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': adminJwt, origin: env.ALLOWED_ORIGIN },
    body: JSON.stringify({ status: 'approved' }),
  }),
  env
);
assert(reapprove.status === 404, `Expected 404 re-approving an already-moderated comment, got ${reapprove.status}`);

// /admin serves the moderation page
const adminPage = await worker.fetch(new Request(`${BASE}/admin`), env);
assert(adminPage.status === 200 && (await adminPage.text()).includes('Pending comments'), 'Expected the admin page to render');

globalThis.fetch = realFetch;

console.log(
  'Comments worker smoke test passed: CORS, path validation (shape and length), Turnstile gating (including hostname mismatch), rate limiting (including under concurrency), admin Origin checking (CSRF), pending-count auth, Access JWT verification (including wrong-email rejection), and the full approve/reject moderation flow.'
);
