---
title: A stopped update from main tries one second route before it reaches Andy
status: proposed
date: 2026-12-29
amends: 0083 (one retry when the branch moved), 0178 (a fix task can start from an update's failing checks)
---

# 0664 — A stopped update from main tries one second route before it reaches Andy

AI-1365.

## Cause

In the week to Dec 29 about 30 stopped tasks reached Andy. Three causes repeat: an update from main resolved its conflict but git refused its push because the branch moved meanwhile ("fetch first", "non-fast-forward"), and updates from main are never retried (ADR-0083); an update merged main but the checks failed (often shared docs over their budget); and about 21 tasks a week "failed" only because another task on the ticket started at the same moment.

## Decision

- **Branch moved:** an update from main whose push git refused because the branch moved runs once more on the PR's current head (`retryOf` the first). A second refusal, or a start the caps refuse, flags `task_failed` with both tries. Policy refusals (protected branch, hook, rule, workflow permission) never match and flag at once.
- **Checks failed after the merge:** the head still stops (ADR-0280), but one fix task starts on it with the failing checks' output before any flag. The fix task's record keeps the update's id (`fixRun.afterSync`, optional, additive). Its pushed head gets an ordinary update from main. If the fix pushes nothing, or the update on its pushed head stops on failing checks again, the ticket is flagged `sync_stopped` naming both tries. No fix task for dependency or toolchain changes.
- **Duplicate start:** a run that loses the start race ends `cancelled`, not `failed`: no Needs-you flag, no failed task.
- Every cap still applies to the extra tries: 3 updates a day per PR, the PR's 2 CI fix tasks and one per head, the cap across projects, quota and pause.

## Consequences

- Good: the three causes settle without Andy most of the time; when they don't, the flag says what each route did.
- Bad: up to one more agent task per stop. Bounded by the caps above.
- Managed projects get it with no change: the control plane runs these tasks for every project.
