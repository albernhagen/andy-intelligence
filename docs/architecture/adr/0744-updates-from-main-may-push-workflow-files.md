---
title: An update from main may push the workflow files main brings in
status: proposed (AI-1496; accepted when its PR merges)
date: 2026-12-31
amends: 0643 (only a build or a fix got workflows write), 0083 (what a sync's push token may carry)
---

# 0744 — An update from main may push the workflow files main brings in

## Context

GitHub refuses a push that changes a file under `.github/workflows/` unless the token has workflows write. The update from main (the sync task) asked for a token without it. So once `main` changed a workflow, the merge of `main` into an open PR could not be pushed (MEDI-368). It was recorded as a platform limit, and trying again repeated it.

## Decision

- When the merge the publish job is about to push changes `.github/workflows/` against the PR head, it asks the run's one push grant with `workflows: true`. Otherwise it asks as before.
- The agent's patch still can't change anything under `.github/`. The workflow content is only what git merged.
- Before it merges, the publish job checks that the commit it was given is on the default branch. That commit's name comes from the job the agent ran in, so it isn't trusted.
- If the App's installation hasn't accepted the permission, nothing is pushed. The reason names the page to accept it on, and the failure is not treated as the platform's to fix. Unlike a build (ADR-0643), the files can't be held back: a merge without them would undo `main`'s change on the branch.

## Consequences

- Updates from main no longer stop on a workflow change.
- One more kind of run can hold workflows write (R-AI-1496).
- An update that conflicts inside a workflow file is still refused: no sync may resolve it.
- A push refused for the missing permission is never retried at once, and Autopilot doesn't restart it. A PR's update from main is tried once a day until the permission is accepted.

## Rejected

- Leave the workflow files out of the merge: the PR would then revert `main`'s change.
- Keep refusing and ask Andy to press GitHub's "Update branch": every workflow change on `main` would cost him a step per open PR.
