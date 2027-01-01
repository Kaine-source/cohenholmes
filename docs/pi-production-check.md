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
`deploy.yml` (see PR #90), already shipping on every deploy.

Right after `npm run build` succeeds, and before the `Deploy` step runs, the
workflow writes `dist/expected-content.json`:

```json
{
  "schemaVersion": 1,
  "commit": "<full 40-char sha>",
  "runId": "<the GitHub Actions run id that produced this>",
  "builtAt": "<ISO-8601 timestamp>",
  "title": "...",
  "link": "https://cohenholmes.co.uk/blog/.../"
}
```

`schemaVersion` is pinned rather than assumed — a consumer built against a
different shape should refuse outright rather than silently misread a field that
moved or changed meaning. `scripts/check-production-mcp.mjs` exports
`validateManifest()`, which enforces this schema exactly (and is reused by the
Pi-side script below, so both sides of this contract are validated identically).

Because Astro's build already copies `dist/` wholesale into what `wrangler pages
deploy` publishes, this file ships to `https://cohenholmes.co.uk/expected-content.json`
as part of the exact same job run that performs the Pages deploy. **The same
manifest is also uploaded as a GitHub Actions artifact** (name
`expected-content-manifest`), tied to that exact run, fetchable later via
`GET /repos/Kaine-source/cohenholmes/actions/runs/{run_id}/artifacts`.

### Why both a public file *and* an artifact — the stale three-way agreement

An earlier version of this design trusted `dist/expected-content.json` alone: its
mere presence on the live site, the reasoning went, is proof it rode along with a
successful deploy, so nothing further needs checking. **Dot found the hole in
that reasoning and reproduced it against the real check script**: a deploy can
"succeed" at the GitHub Actions job level while the actual Pages content never
takes effect on the edge (propagation failure, a rollback, whatever) — and in
that case the live manifest, the live blog index, and the live MCP Worker can
all still agree *with each other*, all three stuck on the same stale commit. A
check that only verifies internal consistency between those three has nothing
to catch that with, and reported healthy.

The fix is independence: get the expected content from a source that doesn't
depend on what the live site currently happens to be serving. The artifact is
that source — it's attached to a specific, independently-identifiable workflow
run (found via the Actions API, by asking "what's the most recent run with
`status=success`?", never by asking the live site about itself). Comparing the
live manifest against the artifact, rather than trusting the live manifest on
its own, is what actually catches a stale deployment.

(A version before *that* had the Pi check out the commit named in a separate
`deployed-commit.txt` and rebuild it locally, with a guard that cross-checked
that SHA against the last 20 successful `deploy.yml` runs. That guard had the
same underlying weakness as the first version above: matching *some* run's head
SHA doesn't guarantee *that specific run's* Pages deploy step succeeded, only
that a run with that head commit existed. Both are superseded by the
artifact-based design here.)

## What the check needs to do

Use `scripts/pi-production-monitor.mjs` as-is — it already implements all of
this. Run it with a `GITHUB_TOKEN` (read access to Actions on this repo is
enough) set in the environment:

```sh
export GITHUB_TOKEN=<token>
node scripts/pi-production-monitor.mjs
```

Exit 0 means all of the following independently agree: the latest successful
deploy run's own artifact, the live `expected-content.json`, the live blog
index, and the MCP Worker. Exit 1 means any of them don't, or any piece of
evidence needed to even make that comparison was missing, malformed, or
unreachable — **the check fails closed on all of these**, never falling back to
"assume healthy":

- no successful `deploy.yml` run can be found at all
- the identified run's artifact is missing, expired, or fails to download
- the artifact doesn't unzip to valid JSON, or the JSON fails strict validation
- the live `expected-content.json` is unreachable, invalid, or — the case above —
  well-formed but doesn't match the artifact
- the live blog index or the MCP Worker don't match the artifact's `{title, link}`
- no `GITHUB_TOKEN` is set

Internally, it does this in order: ask GitHub which `deploy.yml` run on `main`
was most recently `status=success`; fetch *that run's* `expected-content-manifest`
artifact (a zip — the script shells out to `unzip`, present by default on
virtually every Linux distribution including Raspberry Pi OS); validate it;
compare it against the live `expected-content.json`; then feed the artifact's
`{title, link}` into the same live blog/MCP check `check-production-mcp.mjs`'s
`mcp-health` job already uses (`check()`, reused via import, not duplicated).

**Caching**: the artifact is only re-fetched when the independently-selected
"latest successful run" changes — a local cache entry is bound to the exact
run ID it came from, and is never reused once a newer successful run exists. A
cache entry that fails its own validation (tampered, corrupted, wrong schema
version) is treated as broken evidence and fails closed rather than silently
falling back to an unbound fresh fetch. Override the cache location with
`PI_MONITOR_CACHE_PATH` if the default (a file under the OS temp directory)
isn't suitable.

Run `node scripts/pi-production-monitor.mjs --self-test` any time to sanity-check
the logic itself — fully offline, no network, no subprocess, no real files. It
specifically includes the stale-three-way-agreement scenario described above, so
a regression here would be caught before it ever reached the Pi.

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
- The check itself now needs a `GITHUB_TOKEN` (Actions read access) to independently
  select the latest successful run and fetch its artifact — this is new compared to
  the previous (superseded) design, and is the point: that API call is exactly the
  independent source of truth that catches a stale deployment. The separate
  issue-reporting flow below needs its own, differently-scoped token (`issues: write`).

## Suggested schedule

Short-interval polling (e.g. every 15 minutes, matching the old monitor's cadence) is
still reasonable: the check makes a handful of GitHub API calls (list runs, list
artifacts, and — only when the selected run changes, thanks to the SHA-bound cache —
one artifact download) plus the same two live fetches as before. A few calls every 15
minutes is nowhere near a normal GitHub API rate limit for an authenticated token (the
artifact download itself is skipped entirely on a cache hit, which is the common case
between deploys). Deploy-triggered timing would still need the Pi to watch this
repo's deploys some other way — worth doing later, not required for this to be useful
from day one.
