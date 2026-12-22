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

In Zero Trust → Access → Applications → Add an application → Self-hosted:
- Hostname: wherever this Worker ends up (its `*.workers.dev` URL, or a custom
  domain if you bind one — a custom domain makes this step and the URL nicer, but
  isn't required)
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

Tell me the Worker's URL once this is live and I'll wire the frontend (blog post
pages) and the Pi's pending-count endpoint to it.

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
- `POST /api/comments` — `{ path, name?, message, turnstileToken }`. Requires a
  valid Turnstile token; 3 posts per IP per 10 minutes; saved as `pending`.
- `GET /api/comments/pending-count` — `Authorization: Bearer <PI_BEARER_TOKEN>`.
  Returns `{"pending": n}`.
- `GET /admin` — moderation UI, behind Cloudflare Access.
- `GET /admin/api/comments` / `POST /admin/api/comments/:id` — behind Access,
  used by the admin UI.

No raw IP addresses or email addresses are ever stored — only an HMAC of the IP,
used solely for the rate-limit window.
