---
title: A task eval case at a task limit waits, for up to a day, instead of failing
status: proposed (accepted when Andy merges AI-1450's PR)
date: 2026-12-31
amends: 0482 (a held case with no other case of its run running no longer fails)
---

# 0717 — A task eval case at a task limit waits, for up to a day, instead of failing

## Context

ADR-0482 starts a run's cases at once, and fails a case the agent-task limits hold when no other case of its run is running. The first cases of a run have none. On Dec 30, run f11f8116 marked three build cases failed without running them: its pass rate read 66.7% although all six cases that ran passed.

## Decision

1. A case the project's agent-task limit or the global cap holds stays waiting. It is tried again when another case of the run ends, or by the hourly stall check when none is running. The cases after it are still tried.
2. A case that never got an agent task counts in no pass rate.
3. The wait is bounded, because one run is in flight at a time. From 24 hours after its start, a run with cases waiting and none running, whose cases still can't start, skips them with the reason and stops with no verdict, as at the quota reserve. Its `task-evals` check says no task slot came free.

## Consequences

- Good: a score measures only cases that ran.
- Bad: in a project that stays full, a run can hold the one run in flight for a day or more. Other runs are refused and PRs wait on it until then.
- Bad: a run that gives up has no verdict, even if some of its cases passed. An agent's PR then needs another run.
