---
title: A fix task the platform failed runs once more on the same head when its platform fix closes
status: proposed
date: 2026-12-31
amends: 0323 (a fix task no longer waits for the next red check once its platform fix is Done), 0708 (a platform fault gets the one retry once its fix closed)
---

# 0725 — A fix task the platform failed runs once more on the same head when its platform fix closes

AI-1449.

## Cause

ADR-0323 files a platform fix when the platform fails a fix task, and says the fix task then "runs again on its own trigger", the next red check. That trigger never comes: no second fix task runs on one PR head (ADR-0178), and a head whose checks finished gets no new check result. The PR sat red after the platform was fixed, until someone pushed.

## Decision

- **One more:** when the platform fix is Done and the PR is still open on the commit the fix task ran on, the control plane marks that task's stored reason (`fixRun.noPush.retry`) as worth a retry and queues the project's dispatch. The retry is ADR-0708's: one per commit, counted in the PR's cap, under pause, builds off, the cap across projects and quota.
- **The PR moved on:** a new commit is left to its own checks; a closed or merged PR gets nothing.
- **No third:** when the platform fails the retry too, the ticket goes to Needs you once that platform fix is Done, with the PR as its action. The same when the retry can't be recorded or queued.
- **A session's PR** stores nothing, so the hourly sweep starts the retry.
- **Cancelled platform fix:** the same one try a build or refine gets (once in 24 hours, only while the project builds automatically, never when the refusal would repeat). If the PR was closed without merging, nothing else would act on the ticket, so it goes to Needs you.
- **Held in Ready:** a ticket the platform fix moved from In progress to Ready goes back to In progress while its PR is open, since fix tasks only look at PRs of tickets in progress or in review.
- **Unchanged:** updates from main, fix tasks after a stopped update from main, and ADR-0674's retry after the executor's own check run broke.

## Consequences

- Good: fixing the platform also frees the red PRs it stopped.
- Bad: at most one more task per commit, inside the existing cap. A cause that isn't really fixed costs that task and a second platform fix ticket.
- Managed projects get it with no change: the control plane runs these tasks for every project.
