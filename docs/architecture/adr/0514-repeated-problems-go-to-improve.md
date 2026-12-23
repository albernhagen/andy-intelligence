---
title: "Repeated problems go to the next Improve run, not the Inbox"
status: accepted
date: 2026-12-23
---

# 0514 — Repeated problems go to the next Improve run, not the Inbox

AI-1118, part of epic AI-938. The repeated-problems sweep (ADR-0097, AI-459, AI-515) wrote each problem as a pending `AGENTS.md` proposal for Andy, and auto-filed platform-scoped ones as tickets in project AI (ADR-0214). The weekly Improve run is to become the one place that turns problems into changes, so the sweep becomes one of its inputs (one in, one out).

## Decision Outcome

- The sweep records each repeated problem as a config change with a new status, `for_improve`, instead of `pending`. `decidedAt` is when it was recorded. At most 10 wait per project; a waiting one with the same key is updated in place, so each problem has one record.
- An Improve run takes every waiting problem of its project at its start (`takeForImprove`): one transaction moves them to `given_to_improve` with `decidedBy` the run, so each is given to exactly one run.
- A problem comes back only when 3 new PRs or tasks show it after it was last recorded, the same rule as a decided proposal (the sweep reads `latestDecision`, which now also returns these records).
- The sweep keeps labelling the scope (project rule or platform feedback) on the record for Improve, but files no platform-feedback ticket on its own. Proposals pending from before stay in the Inbox for Andy, and Autopilot still decides them.
- The "Repeated problems" PR check lists the problems waiting for Improve instead of pending proposals; same answer shape, never fails.
- A failed recording is logged and counted, never thrown; the automatic sweep treats it as a failed sweep and the next event a minute later retries.
