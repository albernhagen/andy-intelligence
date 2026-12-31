---
title: Session PRs that conflict with main get an update from main too
status: proposed, amended by 0280 (a stopped head gets one more sync after 24 hours), 0740 (up to 10 session PRs a tick beside the 20 agent PRs)
date: 2026-12-10
amends: 0083 (update from main covers a session's PR), 0222 (a session PR's conflict gets a task, not only GitHub's update-branch)
---

# 0246 — Session PRs that conflict with main get an update from main

AI-715. Andy, Dec 10: threads "often get stuck on not picking up merge conflicts". Session PRs (a Claude thread's `claude/<name>` or `<KEY>/<name>` branch, linked to its ticket) sat conflicted until Andy noticed (PRs 672, 686).

## Cause

Update-from-main tasks (ADR-0083, ADR-0222) only looked at PRs a build agent task opened: `SyncRuns` read build runs, and the executor and its publish script accepted only `agent/<KEY>/<run>`. A session PR only got the merge queue's GitHub update-branch (AI-388), which gives up on a real conflict, and only once it was already in the queue.

## Decision

- When main moves, each ticket in In progress or Ready for review whose latest linked PR is open, non-draft, in the project's repo, into the default branch, not a fork, and on a session branch gets the same update-from-main task when GitHub reports a conflict: merge main, resolve keeping both sides' intent, run the project's checks, push a two-parent fast forward.
- Session branches: `claude/<name>` or `<KEY>/<name>` (the agent rules' fallback). The control plane (`SYNC_BRANCH`), the executor's context check and `executor-publish.mjs` hold the same list; any other branch (main, `epic/*`, release branches) is refused. Fix tasks stay agent-only.
- A session PR has no build run, so `SyncRunRecord.buildRunId` is null for its runs. Its stop is read from its own sync runs (no task starts again on the head it stopped on); its daily count is by PR. Same caps: 3 a day per PR, global cap, quota, pause. Drafts are skipped: a thread keeps unfinished work in draft (ADR-0223).
- A stopped task (conflict it couldn't resolve, or checks failed after the merge), agent or session, flags the ticket with a new cause `sync_stopped` whose action opens the PR, naming the files. Before, it showed as a failed task with a restart that couldn't help.
- One tick checks at most 20 PRs (agent first, then sessions).

## Consequences

- A thread no longer has to notice a conflict: its PR is fixed on its branch, and the thread's next push must merge the new commit first (a push is never forced either way).
- The App now pushes to session branches. Risk R-AI-72 is widened to them.
- Managed projects get it with no change: the control plane runs it per project, and they call this repo's executor workflow.
