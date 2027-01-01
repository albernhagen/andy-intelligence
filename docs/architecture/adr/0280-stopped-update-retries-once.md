---
title: A stopped update from main tries the same head once more after 24 hours
status: proposed; amended by 0674 (a platform stop retries once the platform works again); amended by 0765 (the retry comes sooner once main fixes the failed tests)
date: 2026-12-10
amends: 0083 (a stopped head is not stopped for good at once), 0246 (same for a session PR's stop)
---

# 0280 — A stopped update from main tries the same head once more after 24 hours

AI-787, split from AI-786. Andy, Dec 10: "Yes, once per head."

## Cause

An update from main that stops (a conflict it couldn't resolve, or checks failed after the merge) records the PR head, and no update from main ever starts on that head again (ADR-0083, ADR-0246). On Dec 10 the stops came from the platform, not the PR: the build sandbox's git refused the tests' bare repos, so every update's checks failed (fixed by AI-785, PR 759). PR 725 stayed conflicted after the fix, because nothing retries a stopped head until someone pushes.

## Decision

- A stopped head gets **one** more update from main once 24 hours have passed since the stop, if GitHub still reports the PR as conflicting. Whatever that retry's outcome, no other starts on that head. A new head starts the rule over.
- The record is the sync runs themselves, for agent and session PRs alike (`syncsStoppedOn` in `packages/domain/src/sync-runs.ts`): a sync run on the head that is newer than its first stop is the retry. No new stored field; `prSync.stoppedHeadSha` stays the cheap check that says a stopped agent PR's runs need reading. A stop with no recorded time holds (never loops).
- The retry is an ordinary update from main: same caps (3 a day per PR, global cap, quota, pause, builds on), same Needs-you flag if it stops. It starts on the first tick after the 24 hours (any task ending, main moving); there is no timer.
- The stop's Needs-you comment and the update-from-main procedure say the head gets one more try.

## Consequences

- Good: a stop the platform caused clears itself within a day of the platform fix, with no push from Andy or a thread.
- Bad: a stop that was real (a true design conflict) costs one more update-from-main task a day later. Bounded: once per head.
- Managed projects get it with no change: the control plane runs update from main for every project.
