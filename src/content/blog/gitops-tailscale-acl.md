---
title: "A Firewall You Can't Quietly Break: GitOps for My Tailscale ACL"
description: "I moved my homelab's tailnet access rules into Git — with automated tests that refuse to merge any change that re-opens something it shouldn't, including letting an AI-agent box phone home."
pubDate: 2026-12-28
author: "Kaine Cohen"
tags: ["homelab", "tailscale", "gitops", "security", "raspberry-pi", "github-actions", "zero-trust"]
slug: "gitops-tailscale-acl"
draft: false
---

**What does the below show us?**

![Two boxes, "You" and "The Pi", connected by two lines: a solid arrow running from You to the Pi, and a dashed line running from the Pi back to You that ends in a blocked, no-entry symbol instead of an arrowhead.](/blog/diagrams/pi-reachability.png)

A while back I [turned a £70 Raspberry Pi into a homelab SOC](/blog/homelab-soc-raspberry-pi) — MCP servers, a live dashboard, Microsoft Graph alerting, all stitched together over Tailscale. Since then it's grown a lot: it boots from an SSD, it's the exit node for my home network — and it's still running the thing that always made me uneasy, AI agents with shell access to the box.

That unease is what changed how I think about the firewall.

When an assistant can run commands on a machine, the scariest misconfiguration isn't a crashed container. It's the one you don't notice: a quietly re-opened port, a rule that now lets that box reach back into the rest of my network. And my access rules lived where every access rule seems to live — in a web console, edited by clicking, with no review, no history, and no test that any change still holds the line.

So I did the thing I'd tell a client to do. I put the firewall in Git.

## The problem with clicking

Tailscale controls who can talk to what using a policy file — a single document of access rules for the whole tailnet. By default you edit it in the admin console. It works, but it has the same three weaknesses every console-managed control has:

- **It drifts.** Six months of small changes and nobody can tell you why a rule exists.
- **There's no review.** The edit that re-opens SSH to the world looks exactly like the edit that fixes a typo.
- **Nothing tests it.** You find out a change was wrong when something breaks — or worse, when something that should have broken, didn't.

For a box I mostly trust running agents I partly trust, "nothing tests it" was the one I couldn't live with.

## Treating the firewall like code

The whole setup is one file — `policy.hujson` (that's "human JSON": comments and trailing commas allowed) — in a private GitHub repo, plus a GitHub Action:

- **Open a pull request** that changes the policy → the Action runs `test`. Nothing is applied.
- **Merge to `main`** → the Action runs `apply`, pushing the policy to the live tailnet.

That's it. In practice, the console becomes read-only: it still opens, it still lets you click — but anything you change there gets silently overwritten by the next `apply`. Git becomes the source of truth. Every change is a diff, with a reason, that a test has to pass before it can go live.

Here's the heart of the policy — the grants. (I've replaced my real logins with `you@work` and `you@personal`; those are my two single-sign-on identities.)

```hujson
"grants": [
  // My two identities may reach the Pi — on exactly these ports, nothing else.
  {
    "src": ["you@work", "you@personal"],
    "dst": ["tag:homelab"],
    "ip": ["22", "80", "8080", "8081", "8082", "8090", "8100"],
  },

  // Only my personal identity gets the exit node and the home LAN
  // through the Pi's subnet router. My work identity does not.
  {
    "src": ["you@personal"],
    "dst": ["192.168.0.0/24"],
    "ip": ["*"],
  },
],
```

There's a design decision hiding in there that matters more than it looks — and it's the answer to the image at the top: **the Pi is never a `src` anywhere.** It is only ever a `dst`. In plain terms — the Pi can be *connected to*, but it can never *initiate* a connection across the tailnet. It can't reach my Mac. It can't reach my phone. It can serve the dashboard and answer SSH, and that's the end of its reach.

That's the whole blast-radius argument for a box running agents. If something on that Pi is ever compromised, the tailnet itself refuses to let it pivot. To be precise, that's a tailnet-level guarantee: the Pi still has ordinary outbound access on its physical LAN and to the internet — there's no host-level egress firewall here, so locking that down is a separate layer I haven't built yet. But across Tailscale, which is the path that actually reaches my other machines, it simply cannot initiate.

## The seatbelt: tests that fail the PR

Grants describe what I *want*. The part I actually care about is making sure a *future* edit — a tired 11pm "just let me try something" edit — can't quietly undo any of it. That's the `tests` block, and it's the reason this whole exercise is worth it:

```hujson
"tests": [
  // I can reach the Pi's web + MCP + SSH ports.
  {
    "src": "you@personal",
    "accept": ["tag:homelab:80", "tag:homelab:8080", "tag:homelab:22"],
  },

  // I can reach the home LAN through the Pi's subnet router.
  {
    "src": "you@personal",
    "accept": ["192.168.0.5:443"],
  },

  // Least privilege: my WORK identity can reach the Pi,
  // but must NOT be able to reach the home LAN.
  {
    "src": "you@work",
    "accept": ["tag:homelab:8100"],
    "deny": ["192.168.0.5:443"],
  },

  // The anti-pivot rule: the Pi must NEVER be able to initiate
  // a connection to my Mac or my LAN. If a future edit lets it,
  // this test fails and Tailscale refuses to apply the change.
  {
    "src": "tag:homelab",
    "deny": ["you@work:22", "192.168.0.5:443"],
  },
],
```

These aren't comments or good intentions. Tailscale evaluates them against the policy on every pull request — and, just as importantly, again at `apply` time. If I write a rule that lets my work identity wander onto the home LAN, or one that gives the Pi a way to reach back to my Mac, Tailscale's own server-side check refuses to write a policy that fails its own tests. (My policy repo is private, which on GitHub's free tier means no branch protection — so it's Tailscale refusing the bad policy, not GitHub refusing the merge, that's actually doing the enforcing here. Worth knowing before you assume a red check alone is stopping anything.) The invariant is enforced, not hoped for.

That last test is the one I'm proudest of. It encodes a single sentence — *an agent-hosting box can be reached but can never reach out* — as something I am now structurally unable to break by accident.

## The pipeline

The Action itself is small. The important details are the path filter (only policy changes trigger it) and pinning the action to a commit SHA rather than a moving tag:

```yaml
on:
  pull_request:
    paths: ["policy.hujson"]          # PR    -> test
  push:
    branches: [main]
    paths: ["policy.hujson"]          # merge -> apply

jobs:
  acls:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Test ACL (pull request)
        if: github.event_name == 'pull_request'
        uses: tailscale/gitops-acl-action@5a4a17f5708e9bf96f4ee915a95e9f83c2eebe1a   # pinned SHA, not @v1
        with:
          oauth-client-id: ${{ secrets.TS_OAUTH_ID }}
          oauth-secret: ${{ secrets.TS_OAUTH_SECRET }}
          tailnet: ${{ secrets.TS_TAILNET }}
          action: test

      - name: Apply ACL (push to main)
        if: github.event_name == 'push'
        uses: tailscale/gitops-acl-action@5a4a17f5708e9bf96f4ee915a95e9f83c2eebe1a
        with:
          oauth-client-id: ${{ secrets.TS_OAUTH_ID }}
          oauth-secret: ${{ secrets.TS_OAUTH_SECRET }}
          tailnet: ${{ secrets.TS_TAILNET }}
          action: apply
```

The credential is a Tailscale OAuth client scoped to the **policy file only** — read and write, and nothing else. It can't touch devices, keys, DNS or users. It's also not bound to this repo, or even to GitHub — a leaked value would work from anywhere — which is exactly why that narrow scope is doing the real work. If it leaked, the worst it could do is edit the one file I'm already reviewing every change to.

Going live was anticlimactic in the best way. I opened a pull request with a one-line change, the `test` job validated all four tests green, I merged, and the `apply` job wrote the policy to my tailnet in about a minute. Then I checked the Pi: still online, still advertising the home subnet route, exit node still offered. Nothing moved that shouldn't have.

## Doing it without locking myself out

A few things I'd tell anyone trying this, because a firewall change is the one deployment that can cut off its own operator:

**`apply` replaces the *entire* policy.** Whatever is in the file becomes the whole ruleset. So the file has to be faithful before you merge — I built mine from my live policy and checked nothing else depended on it. (Route approvals I'd done by hand in the console survived the switch, which I was glad to confirm rather than assume.)

**Keep an out-of-band way back in.** Before I applied, I dropped off Tailscale entirely and confirmed I could still reach the Pi over my LAN with key-only SSH — a path that doesn't depend on the tailnet at all. If the policy had locked me out, that was my way back. Never deploy a firewall change to yourself without one.

**Pin the action.** `@v1` is a tag that can move under you; a pinned commit SHA can't. For a step that holds the keys to your network policy, that's not pedantry.

**Stop editing in the console.** It still opens, still lets you click — but the moment this is live, anything you change there gets overwritten by the next `apply`. The discipline is the point: if it's not in a merged commit, it won't survive.

## What's next

- **SSH re-auth.** Tailscale SSH is currently set to `accept`; I want to move it to `check` with a periodic re-authentication, so a session can't live forever on a stale grant.
- **Drop the long-lived secret.** The Action also supports OIDC — trading the stored OAuth secret for a short-lived token tied to the specific GitHub Actions run. Given the credential isn't GitHub-bound today, that's the more durable fix, not just a nice-to-have.
- **Faster alerts.** The SOC side still polls Microsoft Graph; replacing that with webhook subscriptions is the obvious next step, though it needs a public receiver — an interesting tension with a setup whose whole point is being private.

None of this is enterprise-grade, and that's fine — it's a Pi on my desk. But the pattern is exactly the one I spend my days arguing for with clients: make the control reviewable, make the invariants testable, and make the dangerous change the hard one to ship by accident. It turns out that's just as satisfying to do for a £70 computer as for a tenant full of them.

*The homelab is open source — the MCP servers and setup guide live [on GitHub](https://github.com/Kaine-source/homelab-soc).*
