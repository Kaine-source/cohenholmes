# Production MCP/blog check — handoff to the Pi monitoring setup

**Current status: not running anywhere yet.** The Pi-side check described here hasn't
been installed or tested. Until it is, there is no automated check that the live site
and the MCP Worker actually agree with what was last deployed — that gap is real and
should stay visible until this handoff is actually picked up, not quietly assumed away.

**The GitHub Actions `mcp-health` job is still in `deploy.yml`, unchanged, and still
runs after every deploy — it has deliberately NOT been removed.** It fetches
`https://cohenholmes.co.uk/blog/` straight from a GitHub-hosted runner and has gotten a
403 on every production run since its first one (31 Dec 2026) — the same symptom
documented in issue #65, where the old `uptime.yml` monitor hit the identical wall
fetching `/`. Nothing on the Cloudflare side has knowingly changed since; the working
theory, not yet confirmed in the Cloudflare dashboard, is that Cloudflare's own
bot/security protection treats GitHub Actions' datacenter IPs the same way it treats
any other non-residential visitor. The Pi's monitoring already runs from a residential
IP and isn't affected, which is why the check described below belongs there instead —
**but this is an additional, independent check, running alongside `mcp-health`, not a
replacement of that job.** Whether to eventually retire `mcp-health` once the Pi-side
check is actually installed and proven is a separate decision, not made here.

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
  "schemaVersion": 2,
  "commit": "<full 40-char sha>",
  "runId": "<the GitHub Actions run id that produced this>",
  "runAttempt": "<the run's attempt number, as a string>",
  "builtAt": "<ISO-8601 timestamp>",
  "title": "...",
  "link": "https://cohenholmes.co.uk/blog/.../"
}
```

(`runAttempt` is new in schema version 2 - see "Binding evidence to an exact run,
attempt and SHA" below for why a run id alone isn't specific enough. A v1 manifest,
missing that field, is rejected outright by a v2-aware validator, not upgraded in
place - see validateManifest() in check-production-mcp.mjs.)

`schemaVersion` is pinned rather than assumed — a consumer built against a
different shape should refuse outright rather than silently misread a field that
moved or changed meaning. `scripts/check-production-mcp.mjs` exports
`validateManifest()`, which enforces this schema exactly (and is reused by the
Pi-side script below, so both sides of this contract are validated identically).

Because Astro's build already copies `dist/` wholesale into what `wrangler pages
deploy` publishes, this file ships to `https://cohenholmes.co.uk/expected-content.json`
as part of the exact same job run that performs the Pages deploy. **The same
manifest is also uploaded as a GitHub Actions artifact**, tied to that exact run
*and attempt*, fetchable later via
`GET /repos/Kaine-source/cohenholmes/actions/runs/{run_id}/artifacts`.

The artifact's name is attempt-qualified — `expected-content-manifest-attempt-N`,
where `N` is `github.run_attempt` at upload time — not a bare, attempt-agnostic
name. GitHub's list-artifacts-for-a-run API returns artifacts from *every*
attempt of a run together, with no documented ordering guarantee; if this job
ever ran more than once within the same run (a full re-run, not the
health-only rerun described below), a bare name could resolve to either
attempt's artifact. Baking the attempt number into the name makes the lookup
an exact match instead of "most likely first result".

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
run, found via the Actions API. Comparing the live manifest against the
artifact, rather than trusting the live manifest on its own, is what actually
catches a stale deployment.

(A version before *that* had the Pi check out the commit named in a separate
`deployed-commit.txt` and rebuild it locally, with a guard that cross-checked
that SHA against the last 20 successful `deploy.yml` runs. That guard had the
same underlying weakness as the first version above: matching *some* run's head
SHA doesn't guarantee *that specific run's* Pages deploy step succeeded, only
that a run with that head commit existed. Both are superseded by the
artifact-based design here.)

### Binding evidence to an exact run, attempt and SHA

Getting the independent source right took two more rounds of review, both of
which Dot reproduced against the actual check script — worth recording here so
the reasoning isn't lost:

1. **"What's the most recent run with `status=success`?" is the wrong question.**
   A workflow run's overall status reflects *every* job in it, including
   `mcp-health` — which, as described above, is still present and still fails on
   every real run. So a naive `status=success` filter never matches any recent
   run at all, and silently lands on some much older, unrelated success instead.
   The fix: ask for the **deploy job's own conclusion** specifically (its latest
   attempt), scanning a bounded window of recent runs newest-first, never the
   run's overall status. See `selectLatestSuccessfulRun()` /
   `getDeployJobConclusion()` in `scripts/pi-production-monitor.mjs`.
2. **Finding the right run isn't enough — the artifact has to prove it's actually
   *for* that run.** An earlier version selected a run, fetched "the artifact for
   that run", and trusted whatever commit/runId the manifest *inside* the
   artifact claimed, without ever checking those against the run it was
   supposedly fetched for. A mislabelled, stale, or otherwise wrong artifact
   would have passed silently. The fix: after fetching a manifest — from a fresh
   download **or from the local cache** — its own `runId`, `runAttempt` and
   `commit` are asserted to match the independently-selected run's, not just
   assumed. See `assertManifestMatchesSelectedRun()`, called on both paths.
3. **"The deploy job's own conclusion" isn't the deploy job's own *attempt*.**
   GitHub's "re-run failed jobs" creates a new attempt for the *whole run*
   without re-running jobs that already succeeded — if only `mcp-health` is
   re-run, the run's overall `run_attempt` advances, but `deploy`'s own last
   execution, and the artifact it uploaded, are still the earlier attempt's.
   Selecting by the job's *own* `run_attempt` (not the run's overall attempt
   count) means a health-only rerun is never mistaken for a new Pages deploy —
   it correctly keeps pointing at the attempt that actually ran `deploy`. See
   `getDeployJobInfo()`.
4. **Identical commit/title/link can mask a mismatched attempt or build time.**
   Dot reproduced this directly: the independently-selected run's artifact was
   run 42 attempt 2 (a genuine redeploy), but the live site's own
   `expected-content.json` was still run 42 attempt 1 — an earlier attempt of
   the *same* run. Rebuilding the same commit twice produces identical blog
   content, so comparing only `{commit, title, link}` between the artifact and
   the live manifest passed this as healthy. It shouldn't have: manifest-write,
   artifact-upload and Deploy all happen within one job execution, so if the
   live manifest names a different run, attempt or build time than the
   independently-selected evidence, the live site was not actually produced by
   *that* deploy, whatever its content happens to look like. The fix: compare
   the **complete** validated manifests — `runId`, `runAttempt` and `builtAt`
   included, not just the content fields — between the artifact and the live
   site. See the full `assert.deepEqual(publicManifest, truth, ...)` in
   `runMonitor()`.

All four gaps had synthetic regressions reproducing them added to
`--self-test` (along with a case for a run whose deploy job succeeded but
which has no artifact at all — the check must fail closed on *that* run's
missing evidence, never silently fall back to an older run's — and a case
proving a genuine health-only rerun is still reported healthy, not wrongly
rejected or wrongly treated as fresh evidence).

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

Internally, it does this in order: scan a bounded window (20) of the most recent
`deploy.yml` runs on `main`, newest first, checking each run's **deploy job's
own conclusion and own run attempt** (never the run's overall status or
overall attempt count — see "Binding evidence..." above) until one succeeded;
fetch *that exact run-and-attempt's* attempt-qualified
`expected-content-manifest-attempt-N` artifact (a zip — the script shells out
to `unzip`, present by default on virtually every Linux distribution including
Raspberry Pi OS); validate it against the manifest schema *and* against the
selected run's own identity (runId/runAttempt/commit — see above); compare the
**complete** manifest (including runId/runAttempt/builtAt, not just
commit/title/link) against the live `expected-content.json`; then feed the
artifact's `{title, link}` into the same live blog/MCP check
`check-production-mcp.mjs`'s `mcp-health` job already uses (`check()`, reused
via import, not duplicated).

**Caching**: the artifact is only re-fetched when the independently-selected
"latest successful run and attempt" changes — a local cache entry is bound to
the exact run ID *and run attempt* it came from, and is never reused once a
newer successful run or a newer attempt of the same run exists. Reading a
cache hit still runs the full identity check above (a relabelled or tampered
entry doesn't get to skip it just because its outer key matches), and a cache
entry that fails either that check or its own schema validation is treated as
broken evidence and fails closed rather than silently falling back to an
unbound fresh fetch. The cache file itself is written atomically (a temp file,
then renamed into place — never a reader sees a partial write), with
owner-only permissions (`0600`) on the file, and in a directory created
`0700` under the operator's own home directory (`~/.cache/cohenholmes-pi-monitor/`)
rather than the shared, world-writable OS temp directory — a predictable path
in a directory other local users can also write to is worth avoiding even
though the file itself is also private. Override its location with
`PI_MONITOR_CACHE_PATH` if that default isn't suitable.

**Bounded I/O throughout**: every GitHub API call carries a timeout, the run
scan is capped at 20 runs, and the artifact download itself is capped at 5MB
(the real manifest is a few hundred bytes — anything near that cap is already
very wrong, and this is checked **while the download streams in**, not only
after the whole response has already been buffered, so an oversized body is
rejected mid-stream rather than fully allocated into memory first).

Run `node scripts/pi-production-monitor.mjs --self-test` any time to sanity-check
the logic itself — fully offline, no network, no subprocess, no real files. It
specifically includes the stale-three-way-agreement and stale-attempt scenarios
described above, plus a genuine health-only rerun (which must still be reported
healthy, not rejected), so a regression in any of this would be caught before it
ever reached the Pi.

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
  select the latest successful deploy *job* (never the run's overall status — see
  above) and fetch its artifact — this is new compared to the previous (superseded)
  design, and is the point: those API calls are exactly the independent source of
  truth that catches a stale deployment. The separate issue-reporting flow below
  needs its own, differently-scoped token (`issues: write`).

## Suggested schedule

Short-interval polling (e.g. every 15 minutes, matching the old monitor's cadence) is
still reasonable: in the common case (the newest run's deploy job already succeeded,
matching the cached run) the check makes one runs-list call, one jobs call, and two
live fetches — the artifact listing and download are skipped entirely on a cache hit.
Worst case (scanning back through several runs to find a successful deploy job, or a
genuinely new run) adds a handful more bounded, timed-out API calls; even at the
20-run scan cap this is nowhere near a normal GitHub API rate limit for an
authenticated token. Deploy-triggered timing would still need the Pi to watch this
repo's deploys some other way — worth doing later, not required for this to be useful
from day one.
