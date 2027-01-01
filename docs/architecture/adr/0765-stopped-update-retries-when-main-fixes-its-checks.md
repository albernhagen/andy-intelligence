---
title: A fix or update from main that failing tests stopped is tried again once main fixes them
status: proposed; amended by 0780 (also after a retry on a stronger model; one uncounted fix task per PR, not 2)
date: 2026-12-31
amends: 0280 (a stopped update's one retry needn't wait 24 hours), 0178 (one more fix task, uncounted, after main is merged in)
---

# 0765 — A fix or update from main that failing tests stopped is tried again once main fixes them

AI-1529.

## Cause

On Dec 31 a change to the sandbox (AI-1490) broke 41 tests in two of medi's test files. Every fix task and update from main that ran in the next 43 minutes stopped on them, though none of their PRs touched those files. A medi PR fixed the tests, but nothing tried the stopped tasks again: an update from main waits 24 hours (ADR-0280) and a fix task never runs again on its commit (ADR-0178). One PR was rebuilt from scratch, and 37 tickets waited on the files of two others.

## Decision

- **What is recorded:** a fix task and an update from main store main's tip when they start (`mainSha`). When failing checks stop one, it stores the test files its reason and failed output name (`failedFiles`, at most 20). The executor's reason names them before the shortened output, so a long output can't cut them.
- **When to try again:** one compare of `mainSha` with main lists a file in `failedFiles`. Only test files count: a source file named in a stack trace says too little, and a wrong guess spends the head's one retry.
- **Update from main:** its one retry on that head starts then, not after 24 hours.
- **Fix task:** the file must also be one the PR doesn't change, by GitHub's full list of its files. GitHub merges main into the PR (`updateBranch`, as the merge queue does) and the PR's checks and reviews run on the new head. If they still fail, a fix task starts there with the fresh findings. If they pass, none is needed. A PR that conflicts is merged by its update from main instead.
- **Once per head:** the head that merge makes (`fixRun.mainRetryHeadSha`) counts as the same head. A later head has its own retry. A fix that already had another try there (ADR-0708, ADR-0764) gets none; if main fixed the test before that try starts, the try itself runs with main merged in.
- **Count:** the stopped fix is marked (`fixRun.mainRetryAt`) and uses none of the PR's fix tasks; the retry does. So each uncounted fix is on a head of its own, and a PR gets at most 2.
- **By hand:** `updateFromMain` and the "Start an update from main" button also work on a `sync_stopped` flag; `updateFromMain` works on the flag of a fix task that failing tests stopped. Both stay within the 10 updates a day, and no automatic retry follows. An update started for a stopped fix is refused when the PR already has main's latest, as nothing would merge. It leaves the fix uncounted only when that fix could still have the automatic retry.
- Pause, builds off, quota and the caps across projects apply as before.

## Rejected

- Start the fix task directly on a merged checkout: the executor's workflow would need a merge step for fix tasks. The findings would also be those of the old head.
- Start from the kept change artifact: the sandbox can't download it, and its patch may not apply after the merge.
- Drop the 24-hour wait for every stop: most stops would then spend their retry on the same failure.

## Consequences

- Good: PRs that main's broken tests stopped move again minutes after main is fixed, with no one starting them.
- Bad: a merge that touches the failing test without fixing it spends the retry early. The PR then waits for Andy, as it does today after a second stop.
- Bad: a test file the checks don't name, or a fix outside the test file, isn't recognized. The update waits its 24 hours and the fix waits for Andy.
- The file names come from output a PR's code writes (R-AI-1529).
- Managed projects get it with no change: the control plane runs these tasks for every project.
