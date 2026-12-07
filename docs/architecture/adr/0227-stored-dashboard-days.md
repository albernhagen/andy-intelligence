---
title: Dashboards read stored agent-task figures per project and day instead of every ended task
status: proposed (Andy picked AI-551 on 2026-12-05; accepted when its PR merges)
date: 2026-12-07
amends: 0020 (dashboard agent-task figures read stored daily records, not the agent tasks), 0045 (dashboards are no longer only computed on read)
---

# 0227 — Stored dashboard figures per project and day

AI-624, split from AI-551: Dashboards you can trust (epic AI-532: UX overhaul). On project AI's dashboards four charts said "Partial: a read cap was reached": one project's dashboard read at most 500 ended agent tasks, and AI ends more than that in eight weeks.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                                                                   |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Record  | One `StoredRunDay` per project and UTC day (collection `dashboardDays`): cost (with unknown-cost reasons), tokens, turns and quota, the same by step and by ticket size, CI green on first try, review blockers, and the day's 5 costliest tasks (ticket ids; keys are looked up on read). |
| Source  | The agent tasks stay the source of truth. A record is derived: rewritten from all the day's ended tasks, never added to, so it can't drift or count a task twice.                                                                                                                          |
| When    | After each run-store write that ends a task, or changes an ended task's status, cost, usage, quota or metrics (the gate writes metrics after the task ends). The run store is wrapped, as for ADR-0183, so every way a task ends is covered.                                               |
| Races   | Each record carries `readAt`, when its tasks were read. The store drops a write read earlier than the stored one, in one transaction.                                                                                                                                                      |
| Fill    | A dashboard read builds each day of its window with no record from that day's tasks and stores it, at most 182 (26 weeks) a read, 10 at once. No per-project build marker: a day is built the first time anyone asks for it.                                                               |
| Caps    | A day's rewrite reads at most 2,000 ended tasks; past it the record says incomplete and the dashboard marks the agent-task figures partial. One dashboard reads at most 182 records per project.                                                                                           |
| Failure | A failed rewrite is logged and never fails the task's own write; the day's next ended task, or a dashboard read of a missing day, writes it again. A failed fill leaves that day out and marks the figures partial for that read.                                                          |
| Sizes   | "By size" uses each ticket's size when the day was last rewritten.                                                                                                                                                                                                                         |
| Tickets | Ticket figures (stage counts, lead time, rework) stay computed on read; AI-625 stores them next.                                                                                                                                                                                           |

Why days, not weeks: a rewrite reads the whole bucket's tasks on every task end. A day holds about a seventh of a week's tasks, so each rewrite reads less, and the 2,000 cap is reached only past 2,000 tasks in one day. A dashboard sums at most 182 small records.

## Considered options

| Option                                 | Why not                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| Raise the 500-task read cap            | Each dashboard load reads every task record (prompt, plan, summary) in the window       |
| One record per project and week        | Each task end re-reads up to a week of tasks; one busy week passes the cap              |
| Counters added to on each task end     | A retried or duplicate report counts twice; a missed one is lost for good (as ADR-0183) |
| A slim stored copy of every ended task | A dashboard still reads one document per task: 5,000 reads for a busy window            |

## Consequences

- Good: a dashboard reads at most 182 small records per project for its agent-task figures, however many tasks ran; no chart is partial below 2,000 tasks a day.
- Good: nothing to migrate and no manual backfill; deleting the collection rebuilds it on the next reads.
- Bad: each ended task costs one more read of its day's tasks and one transaction.
- Bad: a dashboard read can write: once per day of the window that has no record (up to 182 writes the first time a 26-week window is opened).
- Bad: a ticket's size change shows in "by size" only once that day is rewritten.
