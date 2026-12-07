---
title: Dashboards count CI green on first try and review blockers from every ticket-linked PR
status: proposed (Andy picked AI-551 on 2026-12-05; accepted when its PR merges)
date: 2026-12-07
amends: 0227 (a day's CI green and review blockers come from its merged PRs when it has any)
---

# 0229 — Stored PR outcomes for the dashboards

AI-626, split from AI-551: Dashboards you can trust (epic AI-532: UX overhaul). "CI green on first try" and "review blockers" came only from build-agent tasks' metrics, so PRs opened by Claude threads or Andy never counted, and on project AI most PRs are thread PRs.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                                                                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Record  | One `StoredPrOutcome` per repo and PR number (collection `prOutcomes`): `ciFailed`, `reviewFailures` (`<check>@<sha>`, ≤ 50), `mergedAt`, `ticketKey`.                                                                                                                                                                                                                               |
| Source  | The GitHub webhook, already received and verified: a completed `check_run` that failed marks its PRs (≤ 3); a merge into the default branch of a PR linked to a ticket marks it merged and its day dirty (ADR-0227). The merge time is when the delivery was received (the record carries no `merged_at`); the first one is kept, so a redelivery never moves the PR to another day. |
| CI      | A failed check counts only if the default branch's rules require a check of that name (two cached reads), and is not a review check. Only `failure` and `timed_out` count: a run `cancelled` by a newer push failed nothing. Any such failure before the merge means not green on the first try, whoever opened the PR.                                                              |
| Reviews | A review check (adversarial / security review) that concluded `failure` adds one blocker per check and commit; `neutral` (the agent errored) and `cancelled` don't.                                                                                                                                                                                                                  |
| Read    | A day's rebuild lists the PRs merged that day (≤ 2,000, project filtered in memory) and keeps those linked to a ticket. When the day has any, its CI green and review blockers come from them; a day with none (before AI-626) keeps the agent tasks' metrics.                                                                                                                       |
| Failure | Recording never throws and never fails the delivery; a missed failure counts that PR as green. A merged PR's day is marked dirty, so it is counted on the next read.                                                                                                                                                                                                                 |

## Considered options

| Option                                      | Why not                                                                                               |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Read each merged PR's check runs on rebuild | A GitHub read per PR per rebuild, against the App's hourly limit (AI-573); history is lost on re-runs |
| Read the code event log for each day        | It is keyed by delivery, not by PR; a day's rebuild would read every delivery of the window           |
| Keep agent-task metrics only                | Thread and hand-opened PRs never count (the bug)                                                      |

## Consequences

- Good: every ticket-linked PR counts, whoever opened it, with no GitHub read on a dashboard read.
- Good: nothing to migrate; days before AI-626 keep agent-task figures.
- Bad: a PR that failed a check and never merged leaves a small record that is never read; no cleanup yet.
- Bad: a delivery GitHub never sent (or that failed to record) undercounts failures.
