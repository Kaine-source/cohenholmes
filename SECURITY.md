# Security policy

This repository holds a personal site (cohenholmes.co.uk, static Astro site on Cloudflare Pages), a small MCP server, and a Cloudflare Worker (`comments-worker`) behind the blog's comment form. `comments-worker` processes commenter-submitted names and messages, and a hashed IP address for rate-limiting — real personal data, even at this scale — so reports affecting it are treated with the same seriousness as anything else here.

## Reporting a vulnerability

Email **kaine.cohen@cohenholmes.co.uk** with what you found and how to reproduce it. See also [`/.well-known/security.txt`](public/.well-known/security.txt).

Please don't open a public GitHub issue for anything that could be exploited before it's fixed.

## What to expect

- Acknowledgement within a few days.
- A fix or mitigation timeline once the report's confirmed. This is a one-person side project, so turnaround depends on severity and my availability — not a guaranteed SLA.
- Credit in the fix's commit or release notes, if you'd like it.

## Scope

In scope: the Astro site, `mcp-server/`, `comments-worker/`, and the GitHub Actions workflows that deploy them.

Out of scope: third-party services this site depends on (Cloudflare, GitHub) — report those directly to their own security teams.
