---
title: Waiting PRs get one update from main per batch of merges
status: proposed (AI-1578; accepted when its PR merges)
date: 2027-01-01
amends: 0083 (when an update from main starts), 0150 (what the merge queue record keeps)
---

# 0795 — Waiting PRs get one update from main per batch of merges

AI-1578. When Andy merges one PR, others can start to conflict with `main`. Each merge used to start an update from main (an agent task that merges `main` into the PR) at once, so five merges in a row could cost a PR five updates. Meanwhile the inbox still listed the PR as ready, because it read a verdict from before the merge.

## Decision

- **Batch:** merges into `main` less than 5 minutes apart. It ends 5 minutes after its last merge, or 20 minutes after its first if merges keep coming. The next merge after that opens a new batch.
- **Every automatic update waits for the batch to end:** the merge webhook, the tick after an agent task ends, the hourly passes and the merge queue's own request. They ask one function (`maySync`), and it answers `merge_batch` only when nothing else holds the update. Andy's "Start an update from main" doesn't wait.
- **Where it is kept:** `mergeBatch` (first and last merge time) on the repo's merge queue record, so it covers build PRs and session PRs and every API instance. The queue adds its own merges in the write that removes the merged PR, before the webhook about it arrives. Nothing closes a batch: it is over once its end has passed.
- **The delayed start:** each merge queues one `merge_batch` check on the watchdog queue for the batch's end at that moment (`POST /projects/{p}/merge-batch`). Queued checks can't be moved, so a check that arrives while the batch is still open does nothing; the later merge queued its own. If queueing fails, it is logged and the hourly open PR pass starts the updates.
- **Being updated:** `updatingSince` on the PR's build run. It is set when a PR that waited for Andy's merge starts to conflict, and cleared when the merge check finds it ready on the new commit: no conflict, checks and both reviews passed. A tick may also clear it when the conflict goes away on the same commit (`updatingHeadSha`), never on a newer one the merge check may not have judged. The To merge list shows such a PR as being updated, or why its update stopped or none starts (paused, builds off). Merge all and the counts leave it out.
- **Which PRs need Andy is unchanged:** the merge verdict is not touched.

## Consequences

- A conflict waits 5 to 20 minutes before its update starts. That is the price of one update instead of several.
- If merges go on past 20 minutes, a PR can get one update every 20 minutes or so. The cap of 10 a day still holds.
- GitHub often hasn't worked out conflicts seconds after a merge. During a batch such a PR isn't marked; the inbox also asks GitHub itself (cached for a minute), and the end of the batch looks again.
- A waiting update no longer holds the merge check once GitHub says the new commit has no conflict.
- The merge queue may still ask GitHub's own "update branch" for a queued session PR during a batch. It starts no agent task and does nothing on a real conflict.
- Without a watchdog queue (local runs, tests) updates start at once, as before.

## Rejected

- **One check per batch that queues itself again:** one failed requeue loses the batch.
- **Show a PR as being updated from GitHub's answer alone:** on the new commit the conflict is gone while checks still run, and it would look like any PR that was never ready.
