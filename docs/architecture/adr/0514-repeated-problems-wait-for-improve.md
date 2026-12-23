---
title: "Repeated problems wait for the next Improve run, not in the Inbox"
status: accepted
date: 2026-12-23
---

# 0514 — Repeated problems wait for the next Improve run, not in the Inbox

AI-1118, part of epic AI-938. The repeated-problems sweep (ADR-0097) turned each repeated review finding kind and agent task cause into a pending `AGENTS.md` proposal for Andy. The Improve run (ADR-0513) now fixes repeated problems with code, preferring a check over a written rule. Two outlets for the same problem is one too many (one in, one out).

## Decision Outcome

- The sweep records each repeated problem as a config change with a new status, `for_improve`, instead of `pending`. Same fields as before (kind, source, evidence, impact, proposed rule text, scope label); `decidedAt` is the hand-off time and `decidedBy` is `system`.
- One waits per problem (`dedupeKey`): a newer recording updates the waiting one. At most 10 wait per project.
- An Improve run takes every waiting problem in one transaction (`takeForImprove`); each moves to a second new status, `given_to_improve`, with the run as `decidedBy`. Each problem reaches one run once.
- Because `latestDecision` returns these records, the sweep counts only evidence after the hand-off: a problem comes back only on 3 new PRs or tasks, the same rule as after Andy's decision.
- A failed recording is logged and counted, never thrown; the automatic sweep retries on the next event after a minute.
- The sweep no longer files platform-feedback tickets by itself. Pending proposals from before stay decidable in the Inbox.
- The "Repeated problems" PR check lists the waiting problems, in the same answer shape.
- Not decided here: starting the weekly Improve run, which calls `takeForImprove`.
