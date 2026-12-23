# cohenholmes-comments

Self-hosted comment system for the CohenHolmes blog, replacing giscus. A Cloudflare
Worker + D1 database: public submit/list API behind Turnstile and IP rate-limiting,
a moderation queue behind Cloudflare Access, and a bearer-token pending-count
endpoint for the homelab Pi dashboard.

Nothing here is deployed yet. This file is the checklist to go from "code exists"
to "live" — most of it is one-time dashboard setup only you can do (identity/API
access this session can't reach).

## 1. Create the D1 database

```
npx wrangler d1 create cohenholmes-comments
```

Copy the `database_id` it prints into `wrangler.toml`'s `database_id = "REPLACE_ME"`.

## 2. Apply the schema

```
npx wrangler d1 migrations apply cohenholmes-comments --remote
```

(Drop `--remote` to apply to a local dev database instead, for `wrangler dev` testing.)

## 3. Create a Turnstile widget

Cloudflare dashboard → Turnstile → Add widget. Domain: `cohenholmes.co.uk`. Widget
mode: Managed is fine. You'll get a **site key** (public — goes in the frontend) and
a **secret key** (goes in step 5 below, never in frontend code).

## 4. Set up Cloudflare Access for `/admin`

The Worker is routed onto `cohenholmes.co.uk` itself (not `*.workers.dev` — see
`wrangler.toml`'s `routes`), so Access protects that same hostname:

In Zero Trust → Access → Applications → Add an application → Self-hosted:
- Hostname: `cohenholmes.co.uk`
- Path: `/admin*`
- Policy: Allow, include → Emails → `kaine.cohen@cohenholmes.co.uk`
- Identity provider: add Entra ID under Zero Trust → Settings → Authentication if
  you want SSO login instead of the email one-time-code fallback — that's an Entra
  app registration in your own tenant, worth doing yourself rather than through me
- Once created, copy the application's **Audience (AUD) tag** from its overview page

Put your Zero Trust team domain and the AUD tag into `wrangler.toml`'s
`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`.

## 5. Set the three secrets

```
npx wrangler secret put TURNSTILE_SECRET_KEY   # from step 3
npx wrangler secret put IP_HASH_SECRET          # any long random string, e.g. `openssl rand -hex 32`
npx wrangler secret put PI_BEARER_TOKEN         # any long random string — shared with the Pi dashboard
```

## 6. Deploy

```
npm install
npm run deploy
```

Since this deploys onto `routes` on your existing `cohenholmes.co.uk` zone rather
than a `*.workers.dev` subdomain, Cloudflare needs the Worker Routes feature
enabled for that zone (it usually already is) and the route patterns to not
collide with anything else — `/api/comments*` and `/admin*` shouldn't clash with
the Pages site's own routes, but worth a check in the dashboard after first
deploy that both resolve to this Worker rather than 404ing on Pages.

Tell me once this is live and I'll wire the frontend (blog post pages) and the
Pi's pending-count endpoint to it — no separate URL needed since it's all under
`cohenholmes.co.uk` now.

A daily cron (3am UTC) clears the stored IP hash on any comment older than 30
days and deletes rejected comments older than 30 days — nothing to set up for
this beyond the deploy itself.

## Local development

```
npm run dev
```

Needs a `.dev.vars` file (gitignored) with the three secrets above, plus a local
D1 database from step 2 without `--remote`.

## Testing

```
npm run typecheck
npm test
```

`test/smoke.mjs` runs the Worker's fetch handler directly against a fake D1 binding
and stubbed Turnstile/Access-certs responses — no wrangler/workerd needed, covers
the full submit → moderate → approve flow including a real RS256-signed JWT.

## API

- `GET /api/comments?path=/blog/some-post/` — approved comments for that post.
  `path` must match `^/blog/[a-z0-9-]+/?$` and be at most 200 characters.
- `POST /api/comments` — `{ path, name?, message, turnstileToken }`. `path`
  validated the same way; requires a Turnstile token that both verifies and
  reports `hostname: "cohenholmes.co.uk"` (stops a token issued for a different
  site being replayed here); 3 posts per IP per 10 minutes, enforced as a single
  atomic insert so concurrent requests can't race past the limit; saved as
  `pending`.
- `GET /api/comments/pending-count` — `Authorization: Bearer <PI_BEARER_TOKEN>`.
  Returns `{"pending": n}`.
- `GET /admin` — moderation UI, behind Cloudflare Access.
- `GET /admin/api/comments` — behind Access, used by the admin UI.
- `POST /admin/api/comments/:id` — behind Access, and also requires the request's
  `Origin` header to be `https://cohenholmes.co.uk` (Access's session cookie rides
  along automatically, so without this a cross-site page could still trigger a
  moderation action — this check is the CSRF defence).

No raw IP addresses or email addresses are ever stored — only an HMAC of the IP,
used solely for the rate-limit window, and cleared automatically after 30 days.
Rejected comments are deleted outright after the same 30 days.
