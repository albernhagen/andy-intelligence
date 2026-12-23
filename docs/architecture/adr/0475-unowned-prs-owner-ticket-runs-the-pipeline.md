---
title: The owner ticket of an unowned PR is the agent's and runs the pipeline
status: proposed (accepted when Andy merges AI-990's PR), amended by 0485 (a clean PR merges through its owner ticket)
date: 2026-12-22
amends: 0253 (who owns an unowned PR, which PRs get a fix, when Needs-you shows), 0116 (a red Dependabot PR gets a fix ticket from main, never a push to its branch)
---

# 0475 — The owner ticket of an unowned PR is the agent's and runs the pipeline

AI-990. Under ADR-0253 an unowned PR (one no ticket owns, opened by Dependabot, the App or a ticket-less Claude session) got a Backlog owner ticket assigned to Andy only when a session PR conflicted, and every kind became a Needs-you row after 24 hours. Andy wants the platform to work these PRs itself and to hear about them only when it can't.

## Decision

- **Every unowned PR gets an owner on the first sweep that reads it** (the hourly sweep, after the PR's first 2 hours, as before): a chore assigned to the agent (`assignee: agent`), linked to the PR and moved to Ready for review, the stage of any ticket with an open PR. The move is the system's, forced, so no build is dispatched from Ready: the owner ticket has nothing to build.
- **A red PR gets one fix, from main**: a required check that failed over 2 hours ago files one fix ticket, built by an agent on a branch from the latest main, which makes the PR's change plus the fix in its own PR. This now covers App and session PRs, not only Dependabot's. Nothing ever pushes to a Dependabot branch. The App's config proposal PR (`agent-rules/`) gets none: it closes when red for a day (AI-1042). Caps unchanged: one per PR ever, `BOT_FIX_DAILY_CAP` (3) per repo per 24 hours; past it Needs-you `bot_pr_fix`, whose note names the cap.
- **A conflicting session PR gets the update from main** through its owner ticket (`SyncRuns.updateOwnedPr`, ADR-0246 caps, daily cap flagged `sync_cap` with the cap named). The sync tick also finds it now, since the owner sits in a PR stage.
- **Needs-you `pr_unowned` only for what the platform can't settle**: after 24 hours, a PR with no fix due and no update from main running for it (green and waiting on a review, checks cancelled or never run, a conflicting App or bot PR, a session PR outside the project's first repo, builds off or paused, a fix that closed without settling it).
- **Settled from any open stage**: the PR merging moves its owner ticket to Done, closing to Cancelled, whatever open stage it is in (webhook: one ticket list; sweep: the run's one ticket list).
- **The hourly open PR pass (AI-981) skips owner tickets**: the unowned PR sweep works their PRs, so idle owner tickets in Ready for review don't use up the pass's PR reads.
- **Caps unchanged** (ADR-0028, ADR-0191): `MAX_NEW_TICKETS` (5) counts owner and fix tickets together, `MAX_PR_READS` (10), the sync caps. A per-run cap only delays a PR to the next hourly sweep, so it is logged, not flagged; the daily caps, which stop work, flag Needs-you naming the cap.

## Not changed

- Merge rules: an owner ticket in Ready for review doesn't offer its PR to the merge queue or the all-clean auto merge. Both find a PR's ticket by the key in its branch or description, which an unowned PR lacks.
- A fix task (ADR-0178) on the PR's own branch: the executor pushes a fix only to a build's `agent/` branch, and an update from main only to a session branch. A run on an App branch would need executor changes; this ADR doesn't make them.

## Consequences

- Dependabot, App and session PRs are worked without Andy; he sees one row only when the platform has run out of moves.
- More tickets: every unowned PR open over 2 hours gets one, even those that merge on their own soon after (they settle to Done on the next sweep or the close webhook).
- An owner ticket idle in Ready for review can show as stalled (AI-987, report-only).
- Risk [R-AI-730](../../security/risks/R-AI-730.md) grows: App and session PRs can start a capped fix build. Risk [R-AI-990](../../security/risks/R-AI-990.md).
