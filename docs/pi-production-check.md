# Production MCP/blog check — handoff to the Pi monitoring setup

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

1. Get the expected `{title, link}` for the commit that's actually deployed. Simplest
   path: on the Pi, `git pull` this repo, `npm ci && npm run build`, then:
   ```sh
   node scripts/check-production-mcp.mjs --expected dist/blog/index.html
   ```
   prints that JSON (also written to `$GITHUB_STEP_SUMMARY` if set, which won't be the
   case on the Pi — so it lands on stdout).
2. Feed that into the live check:
   ```sh
   EXPECTED_LATEST_POST='<json from step 1>' node scripts/check-production-mcp.mjs
   ```
   Exit 0 = public blog index and the MCP Worker both agree with the build. Exit 1 =
   they don't, or either is unreachable — the printed error says which.

Run `node scripts/check-production-mcp.mjs --self-test` any time to sanity-check the
script itself (offline, no network) before relying on it.

## Reporting a failure — reuse the existing pattern, don't invent a new one

The retired `uptime.yml` already had a working, proven open-issue / auto-close flow.
Wire the live check into the same shape rather than a new reporting path:

```sh
# on failure:
gh label create monitoring --color B60205 --description "Automated site monitoring" --force
existing="$(gh issue list --label monitoring --state open --json number --jq '.[0].number // empty')"
body="A production MCP/blog check failed on the Pi. [details/log excerpt here]"
if [ -n "$existing" ]; then
  gh issue comment "$existing" --body "Still failing — $body"
else
  gh issue create --label monitoring --title "Production MCP/blog check is failing" --body "$body"
fi

# on recovery:
for n in $(gh issue list --label monitoring --state open --json number --jq '.[].number'); do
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

## Suggested schedule

Short-interval polling (e.g. every 15 minutes, matching the old monitor's cadence)
is reasonable given the check is cheap and idempotent. Tighter, deploy-triggered
timing would need the Pi to watch this repo's deploys some other way (e.g. polling
the Actions API for new `deploy` job successes) — worth doing later, not required
for this to be useful from day one.
