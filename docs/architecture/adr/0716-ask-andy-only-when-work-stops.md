---
title: Ask Andy only when work really stops
status: proposed (Andy asked for it on 2026-12-31 and chose rules 4 and 5; accepted when its PR merges)
date: 2026-12-31
amends: 0299, 0237, 0201, 0663
---

# 0716 — Ask Andy only when work really stops

## Context

Andy (Dec 31): "make sure notifications really need me for all managed projects and find ways to optimize further if we can." On Dec 30 six "blocking all work" alerts went out while the projects kept merging; those traced were each about one ticket or PR. Andy chose "Both" for the two rules that touch security (4 and 5).

## Decision

1. A platform fix blocks all work (ADR-0299) only while three or more open tickets of one project wait on it. With fewer, its ticket is an ordinary row that Autopilot's usual rules and caps apply to. Autopilot never starts one flagged `platform_fix`.
2. A project is stalled only when nothing started or merged in it for 24 hours.
3. A cancelled platform fix (ADR-0237) starts its waiting tickets again once in 24 hours when the project auto-builds; otherwise they go back to Andy.
4. A security alert (ADR-0201) leaves Needs-you while its own bump ticket is moving, for at most 48 hours. Moving means the platform builds the ticket on its own; the alert shows whenever that isn't certain.
5. Refine's cost `trust` (ADR-0663) means access, credentials, security, private data, publishing or steering text. Product wording and made-up sample data are not `trust`, so Autopilot may answer them.

## Consequences

- A platform fault that stops one or two tickets reaches Andy through the usual 10-minute push, not at once.
- A slow security fix can go unseen in the inbox for up to 48 hours. GitHub still lists the alert.
- The keyword check in `tolerance.ts` still holds a security question refine under-rates.
