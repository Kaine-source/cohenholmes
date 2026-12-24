---
title: "What 2026 taught me, and the plan for 2027"
description: "Three things 2026 actually taught me about building with AI, and the structured 12-week sprint I'm running in 2027 to turn identity and security experience into applied AI practice."
pubDate: 2026-12-24
tags: ["ai", "career", "governance"]
draft: false
---

I usually write these posts about a specific question. This one's just about the year —
what actually changed in how I think, and what I'm doing differently because of it.

## Three things 2026 actually taught me

**Skipping the foundations to get to "AI" faster is how you end up blocked, not fast.**
It's tempting to jump straight to agents and models and skip the parts that feel like
homework — HTTP semantics, how a database actually handles a duplicate write, why a 403
and a 429 are different problems. Every time I've tried to shortcut that this year, it's
cost me more time later, not less, because the AI tooling on top of shaky foundations just
builds the blocker faster. The boring stuff turned out to be the actual prerequisite, not
a distraction from the real work.

**AI agents have genuinely changed what I can build, not just how fast I build it.** This
site is the evidence: the Conditional Access Policy Builder, the AI Governance Readiness
Check, a read-only MCP server exposing the blog to any agent, and — most recently — a
self-hosted comment system (Worker, D1, Turnstile, Cloudflare Access, the lot) to replace
a third-party embed. None of that was "AI wrote it for me." It was scoping the problem,
pushing back on what came out, testing it properly, and iterating — with an agent as a
genuine working partner rather than an autocomplete. Same story on the homelab side: a
Raspberry Pi running its own MCP servers against Tailscale and Microsoft Graph, now
monitoring things I used to check manually. The throughput difference is real, but it's a
difference in what I can attempt, not a shortcut past understanding it.

**Governance is still the hard part — and it doesn't get easier because AI is involved.**
The recurring theme in almost everything I wrote this year — Conditional Access, AI
governance, ALM strategy — is the same one: the technology is rarely the constraint. Getting
an agent's access model, a policy, or a change process to actually fit how an organisation's
business processes really work is the genuinely hard problem, and it's an identity and
governance problem whether or not AI is anywhere near it. That's exactly the ground I
already knew, which is probably why it's the thing I noticed most clearly.

## What 2027 looks like

Not a course marathon. A structured 12-week practical sprint, roughly three hours a week,
built around one rule: every week produces a small, tested, working thing — not notes
about a thing. The shape of it:

1. **Software foundations** — Python, Git, HTTP, SQL, a small tested API. The unglamorous
   layer underneath everything else, done properly before anything AI-shaped gets added.
2. **Models and grounded answers** — LLM fundamentals, structured outputs, retrieval-
   augmented generation — with labelled test sets and measured accuracy, not vibes.
3. **Agents, tools and security** — MCP, agent design, and the part I actually care most
   about: proving that untrusted input can't expand what an agent is allowed to do.
4. **Evaluation, deployment and business value** — reliability testing, operations, and
   being able to explain the architecture, the cost, and the failure modes out loud,
   without an AI prompt to lean on.

The discipline underneath all four phases is the same: self-rate honestly on a 0–3 scale
(0 unfamiliar, 3 can debug and explain the trade-offs unaided), and don't move on until you
can actually explain it back, not just get it working once. That's a deliberate correction
for the first lesson above — the whole plan exists because I don't want to repeat the
foundations mistake at a bigger scale.

Where it's pointed: applied AI roles that sit between architecture and delivery — designing,
building, securing and explaining real systems, not just prototyping them. That's a direction,
not a promise to myself about a specific job by a specific date. Qualifications and job
markets both move; transferable competence doesn't.

If you're doing something similar — moving from a non-engineering specialism into applied
AI, or running your own structured learning sprint — I'd genuinely like to hear how you've
approached it. Most of what I read is either marketing or a bootcamp sales page; not much
of it is "here's what I actually did and what broke."
