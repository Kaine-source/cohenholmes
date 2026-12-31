# Production MCP/blog check — handoff to the Pi monitoring setup

**Current status: not running anywhere yet.** The GitHub Actions version is removed
(see below for why) and the Pi-side replacement hasn't been installed or tested. Until
it is, there is no automated check that the live site and the MCP Worker actually
agree with what was last deployed — that gap is real and should stay visible until
this handoff is actually picked up, not quietly assumed away.

This replaces the GitHub Actions `mcp-health` job that used to run after every deploy.
That job fetched `https://cohenholmes.co.uk/blog/` straight from a GitHub-hosted runner
and got a 403 on its very first production run (31 Dec 2026) — the same symptom
documented in issue #65, where the old `uptime.yml` monitor hit the identical wall
fetching `/`. Nothing on the Cloudflare side has knowingly changed since; the working
theory, not yet confirmed in the Cloudflare dashboard, is that Cloudflare's own
bot/security protection treats GitHub Actions' datacenter IPs the same way it treats
any other non-residential visitor. The Pi's monitoring already runs from a residential
IP and isn't affected, which is why this check belongs there instead.

**Nothing here is wired up yet.** This is the handoff only — the actual cron/script
install on the Pi, and any Cloudflare-side change, is a separate, reviewed step.

## What the check needs to do

1. **Get the commit that's actually deployed — don't assume it's whatever `main` is
   right now.** `main` can move between a deploy and whenever the Pi's check happens
   to run, and building the wrong commit would compare the live site against a build
   that was never actually shipped. Each deploy now writes its own commit to a small
   public file, so fetch the deployed commit from the same place the live site itself
   reports it — **then confirm it against GitHub's own record before trusting it,
   not just the live site's say-so.** `deployed-commit.txt` is fetched over the open
   internet, and the next step runs `npm ci` (arbitrary install scripts) and a full
   build against whatever SHA this returns — check it out and build it only once
   GitHub's own deploy history confirms it's real, not on the file's content alone:
   ```sh
   DEPLOYED_SHA="$(curl -fsS https://cohenholmes.co.uk/deployed-commit.txt)"

   # Shape-check first: deployed-commit.txt is plain text served over the open
   # internet, so confirm it's actually a 40-char hex SHA before it goes anywhere
   # near a query string, a checkout, or a build.
   if ! [[ "$DEPLOYED_SHA" =~ ^[0-9a-f]{40}$ ]]; then
     echo "deployed-commit.txt returned something that isn't a 40-char hex SHA:" \
          "'$DEPLOYED_SHA' — refusing to use it." >&2
     exit 1
   fi

   # Trust, but verify: only check out a SHA that GitHub's own Actions history shows
   # as the head of an actual successful `deploy` run on main — not just whatever
   # deployed-commit.txt happens to contain.
   trusted="$(gh api "repos/Kaine-source/cohenholmes/actions/workflows/deploy.yml/runs?status=success&branch=main&per_page=20" \
     --jq ".workflow_runs[] | select(.head_sha == \"$DEPLOYED_SHA\") | .head_sha" | head -1)"
   if [ -z "$trusted" ]; then
     echo "deployed-commit.txt reports $DEPLOYED_SHA, which isn't among the last 20" \
          "successful deploy runs on main — refusing to check it out or build it." >&2
     exit 1
   fi

   git fetch origin main
   git checkout "$DEPLOYED_SHA"
   ```
   This needs the same `gh`-authenticated token as the issue-reporting step below (read
   access to Actions runs is enough; no write scope needed for this part).
2. Build exactly that commit and get its expected `{title, link}`:
   ```sh
   npm ci && npm run build
   node scripts/check-production-mcp.mjs --expected dist/blog/index.html
   ```
   prints that JSON (also written to `$GITHUB_STEP_SUMMARY` if set, which won't be the
   case on the Pi — so it lands on stdout).
3. Feed that into the live check:
   ```sh
   EXPECTED_LATEST_POST='<json from step 2>' node scripts/check-production-mcp.mjs
   ```
   Exit 0 = public blog index and the MCP Worker both agree with the deployed commit.
   Exit 1 = they don't, or either is unreachable — the printed error says which.

Run `node scripts/check-production-mcp.mjs --self-test` any time to sanity-check the
script itself (offline, no network) before relying on it.

## Reporting a failure — reuse the existing pattern, with its own label

The retired `uptime.yml` already had a working, proven open-issue / auto-close flow —
reuse that shape, but **with a label scoped to this check specifically**, not the
shared `monitoring` label the DNS/SPF/DKIM checks already running on the Pi use.
Searching or auto-closing by the shared label would catch — and could wrongly close —
an unrelated monitoring issue that's still genuinely failing. Apply `monitoring` too
if you want it to also show up in that umbrella view, but every search/close below
keys on the dedicated label alone:

```sh
# on failure:
gh label create mcp-blog-check --color B60205 --description "Production MCP/blog verification" --force
existing="$(gh issue list --label mcp-blog-check --state open --json number --jq '.[0].number // empty')"
body="A production MCP/blog check failed on the Pi. [details/log excerpt here]"
if [ -n "$existing" ]; then
  gh issue comment "$existing" --body "Still failing — $body"
else
  gh issue create --label mcp-blog-check --label monitoring --title "Production MCP/blog check is failing" --body "$body"
fi

# on recovery — only this check's own label, never the shared one:
for n in $(gh issue list --label mcp-blog-check --state open --json number --jq '.[].number'); do
  gh issue comment "$n" --body "Recovered — checks passing again."
  gh issue close "$n"
done
```

This needs a `gh`-authenticated token with `issues: write` on this repo, available to
whatever runs on the Pi — a separate credential/secret decision, not made here.

## What this does and doesn't affect

- The Cloudflare Pages deploy itself (`deploy` job in `deploy.yml`) is and was always
  independent of this check — it never depended on it, isn't rolled back by any of
  this, and keeps reporting its own pass/fail exactly as before.
- No Cloudflare rule, secret, or dashboard setting is touched by this change. If the
  403's root cause does turn out to need a Cloudflare-side fix for some other reason,
  that's a separate, explicitly-reviewed step — see the diagnosis in [issue #65](https://github.com/Kaine-source/cohenholmes/issues/65)
  for the options considered (a scoped WAF skip rule keyed to a secret header was the
  leading one, specifically because it doesn't loosen protection for anyone else).
- No cron, systemd timer, or script is installed on the Pi by this PR.
- No live verification is currently running anywhere — see the status note at the top.

## Suggested schedule

Short-interval polling (e.g. every 15 minutes, matching the old monitor's cadence)
is reasonable given the check is cheap and idempotent. Tighter, deploy-triggered
timing would need the Pi to watch this repo's deploys some other way (e.g. polling
the Actions API for new `deploy` job successes) — worth doing later, not required
for this to be useful from day one.
