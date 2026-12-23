---
title: The weekly merged PR audit is a weekly review type whose findings the control plane files as tickets
status: proposed (AI-1068; accepted when Andy merges its PR)
date: 2026-12-22
amends: 0221
---

# 0448 — Weekly merged PR audit

AI-1068. Andy wants the system to check a few merged PRs a week against their tickets and hand him fixes, not reports. The weekly reviews (ADR-0221) already start one capped, read-only task per project and type a week; until now their findings only became tickets when Andy chose so on the Reviews page.

## Decision Outcome

- A fourth weekly type, `audit` (step `merged-pr-audit`), in `WEEKLY_REVIEW_TYPES`, run by the existing pass with the same caps (2 starts per project a week, 5 per pass, 80 turns, 30 minutes) and its own switch (`systemReviews.audit`, on by default like the others). No new runner, queue or scheduler.
- Its `prepare` samples at most 3 PRs merged in the last 7 days that are linked to a ticket, uniformly at random, from the release notes (one note per merged PR), and puts each PR's note and ticket (capped) in the prompt. A per-PR Attention score (AI-1016) will weight the sample once it exists. No such PR: the week is stored `not_applicable` and no task starts.
- The agent stays read-only and returns `WeeklyReviewOutput`; each finding names the merged ticket it is about (`auditedTicket`).
- New: when the result lands, the control plane files each finding as a ticket in Ideas, through the Reviews page's own claim-then-create path, as `agent:<runId>`. Only `audit` runs may be filed this way. The ticket's title names the merged ticket (`Audit of TRL-12: …`) and its body says `Merged ticket: TRL-12`.

## Consequences

- Agent output now creates tickets without Andy. Bounded: at most 20 per run, plain text, in Ideas (no spend, no start), claimed per finding so a replay or race never files twice. Risk R-AI-1068.
- The weekly summary waits for the audit's week too; a not-applicable week counts as landed.
- The executor needs no change: an unlisted step gets the profile's read-only default.
