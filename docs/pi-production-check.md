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

## The expected-content manifest (repo-side contract)

This is the contract the check relies on, and it stands on its own regardless of
whether or when the Pi side is actually installed — it's produced entirely by
`deploy.yml`, already shipping on every deploy.

Right after `npm run build` succeeds, and before the `Deploy` step runs, the
workflow writes `dist/expected-content.json`:

```json
{ "commit": "<full 40-char sha>", "title": "...", "link": "https://cohenholmes.co.uk/blog/.../" }
```

Because Astro's build already copies `dist/` wholesale into what `wrangler pages
deploy` publishes, this file ships to `https://cohenholmes.co.uk/expected-content.json`
as part of the exact same job run that performs the Pages deploy — not a
separate step, not a rebuild, the same `dist/` directory. **That ordering is the
whole point**: the manifest can only ever reach production by riding along with a
deploy whose own `Deploy` step succeeded. There's no other path content takes to
get there. Fetching it from the live site and finding it present *is* the proof
it came from a successful deployment — nothing further needs confirming against
GitHub's own Actions history.

(An earlier version of this design had the Pi check out the commit named in a
separate `deployed-commit.txt` and rebuild it locally, with a guard that cross-
checked that SHA against the last 20 successful `deploy.yml` runs before trusting
it. That guard was weaker than it looked: matching *some* run's head SHA doesn't
guarantee *that specific run's* Pages deploy step actually succeeded, only that a
run with that head commit existed. The manifest above replaces both the file and
the guard — there's no SHA to validate and no local build to run at all.)

## What the check needs to do

1. Fetch the manifest and pull out the `{title, link}` pair:
   ```sh
   EXPECTED_LATEST_POST="$(curl -fsS https://cohenholmes.co.uk/expected-content.json \
     | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(JSON.stringify({title:d.title,link:d.link}))')"
   ```
   (`jq -c '{title,link}'` works identically if the Pi already has `jq`; the `node -e`
   form above needs nothing beyond what the check itself already requires.)
2. Feed that straight into the live check:
   ```sh
   export EXPECTED_LATEST_POST
   node scripts/check-production-mcp.mjs
   ```
   Exit 0 = public blog index and the MCP Worker both agree with what's actually live.
   Exit 1 = they don't, or either is unreachable — the printed error says which.

No `git checkout`, no `npm ci`, no `npm run build`, and no GitHub token needed for
any of this — `check-production-mcp.mjs` itself has no dependencies, so the Pi
only needs a copy of this one file and a working `node`. Keep that copy updated
by pulling this repo occasionally (daily is plenty — the script's logic changes
rarely and, unlike before, doesn't need to track the exact deployed commit at
all); that update cadence is now fully decoupled from how often the check itself
runs, and from whether the Pi install has happened yet at all.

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
- The check itself (steps 1-2 above) needs no `gh` token and no GitHub API access at
  all - only the separate issue-reporting flow below does, and only for its own
  `issues: write` calls.

## Suggested schedule

Short-interval polling (e.g. every 15 minutes, matching the old monitor's cadence) is
even cheaper now than before: the check is two `curl`s and a comparison, with no
local build in the loop at all, so there's no real cost argument against running it
more often than that if you want tighter detection. Deploy-triggered timing would
still need the Pi to watch this repo's deploys some other way (e.g. polling the
Actions API for new `deploy` job successes) - worth doing later, not required for
this to be useful from day one.
