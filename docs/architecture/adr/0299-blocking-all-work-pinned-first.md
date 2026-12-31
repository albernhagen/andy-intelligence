---
title: Items blocking all work are pinned first in Needs-you, the header and email
status: accepted, amended by 0716 (a platform fix or stalled project counts only when work really stops)
date: 2026-12-13
amends: 0211 (the daily digest leads with them; a second, at-once email for them)
---

# 0299 — Items blocking all work are pinned first in Needs-you, the header and email

AI-901. Andy (Dec 13): "I want to ensure we have some critical 'needs me' section for any blocker that halts all progress (e.g. if main is red and a fix needs my review and merge)."

## Context

A red default branch, a failed deploy or quota at the pause level stops every ticket in a project, or in every project, yet each showed as one row among many: a fix PR for a red main sat under "Ready to merge" beside ordinary PRs, a `main_red_fix` flag under "Failed work", a held repo only in What's next, quota pause only in a banner. The Needs-you email waits out a 10-minute window and the digest comes once a day.

## Decision

1. **One list of causes.** `HALTING_CAUSES` (`packages/domain/src/critical-blockers.ts`) names every cause with its title and why it stops all work: a repo held for a red default branch past the hold cap (`main_red`), a fix for a red main or a failed deploy waiting for Andy's merge (`fix_merge`) or flagged for him (`fix_ticket`), the Needs-you causes `main_red_fix`, `deploy_fix` and `platform_fix`, and quota at the pause level (`quota_paused`). A fix is known by its title prefix (`Fix main: `, `Fix deploy: `, ADR-0225, ADR-0251).
2. **A first Needs-you group, "Blocking all work"** (`critical` in `NEEDS_YOU_GROUPS`). Halting tickets and fix PRs stay ticket and merge rows; their group is `critical`, whatever else they hold. A held repo and quota pause have no row of their own, so they are new rows (`criticalBlockers` on `GET /api/needs-you` and MCP `list_needs_me`, counted as `counts.blockers`). A held repo whose fix PR already waits for Andy is that PR's row only.
3. **A banner on every page** while any exist: how many, the first one's title, a link to its row (`/all/inbox?item=…`). It replaces the quota banner's pause line; the clear sits on the quota row.
4. **First in the daily digest** (its sections are the groups).
5. **Emailed at once.** A sweep on the email flush queue's path, queued every 15 minutes, emails rows not emailed yet in one email, past the batching window. Each row is emailed once while it lasts; settled and back, again. Own cap: 6 a UTC day (ADR-0191); past it the inbox, banner and digest still show them. A project whose email switch is off is left out. Push (AI-792) joins once push sending lands.
6. **Autopilot never settles one.** Its rules skip halting tickets (no restart, no move) and its "Why you" says `halts_all_work`.

## Consequences

- One read per inbox load more: the project list (cached), one merge queue record per repo and the quota's latest readings, inside the per-caller cache of `GET /api/needs-you`; the sweep adds about 96 reads of the inbox's sources a day.
- A global cap held for hours is not a cause: the run watchdog ends lost tasks, so it clears itself. A cause is added by a row in `HALTING_CAUSES` and the code that finds it.
- Every managed project gets it: it is all control plane, no repo files.
