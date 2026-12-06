---
title: While main is red, a PR that fixes it merges through the hold
status: proposed (accepted when merged)
date: 2026-12-06
amends: 0154 (one exception to the red-main hold; the queue passes over a held entry)
---

# 0219 — A fix for a red main merges through the hold

AI-596: A thread can merge its own fix for a red main through merge_pr.

## Context and Problem Statement

ADR-0154 holds every merge into the default branch while a required check has failed on its tip, including the PR that fixes it. Fixing `main` was Andy's merge on GitHub. On Dec 6 two overnight reds (flaky checks) each stalled the queue for hours waiting for him, and open PRs drifted into conflicts.

What makes the hold safe is that nothing lands that wasn't tested on top of the break. A PR can prove that from facts the verdict already reads.

## Considered Options

1. **Waive `main_red` for a PR that contains main's red tip and passes every red check on its own head.** Facts only (the head's check runs, `headContains`); no PR text.
2. **Waive it for a PR its session labels or names as the fix.** PR text or a label anyone with push can set: not a fact (ADR-0124).
3. **Keep the hold; re-run main's failed check once before holding.** Helps flakes only (approved separately); a real break still waits for Andy.

## Decision Outcome

Option 1.

| Rule             | What it does                                                                                                                                                                                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A fix            | Main is red, the PR's head contains main's tip (`upToDate`), and every check failing on main has a run on the head from the reporter its branch rule names, every such run completed and passed (`headPassesChecks` in `merge-facts.ts`). The verdict drops `main_red` and reports `fixesMainRed`.                    |
| Why it's safe    | A squash merge lands the head's tree. That tree contains the red tip and passed what is red, so `main` after the merge passes it too (or the red was a flake, and the merge is still tested on the broken tip).                                                                                                       |
| Not a fix        | Behind main, a red check missing, running, failed or from another reporter on the head, or a fact unread: still `main_red`, held, never synced into the red tip (ADR-0154).                                                                                                                                           |
| Every other rule | Unchanged: mode, kept and high-risk paths, the gate, reviews, findings, labels, Ready for review, owner-only and the hourly cap. A fix touching a kept path is still Andy's merge.                                                                                                                                    |
| One rule         | In `mergeVerdict`, so `merge_pr`, the gate (agent PRs) and the queue all apply it.                                                                                                                                                                                                                                    |
| Queue            | A held entry no longer stops the queue: the next entry is judged (`skip`), so a fix queued behind a held PR merges. Still at most `MAX_STEPS_PER_ADVANCE` judgements per event (ADR-0028). A fix's judgement (merge, or waiting on anything else) never releases the hold; the next judgement on main's new tip does. |

### Consequences

- Good: a thread (or build agent) merges its own fix through `merge_pr`; Andy isn't woken for a red main he didn't cause.
- Good: no new input or trust: the waiver reads only check runs and ancestry the verdict already reads.
- Bad: any up-to-date PR that passes the red check counts as a fix, including one that only proves the red was a flake. That is safe (tested on the red tip) but means a flaky red holds only PRs behind main. Flaky tests are fixed, not retried (Andy, 2026-12-06).
- Bad: while held, an event may judge up to five queued PRs instead of one (bounded by `MAX_STEPS_PER_ADVANCE`).
- Unchanged: the 30-minute note, the hold record and the release on green (ADR-0154, ADR-0199).
