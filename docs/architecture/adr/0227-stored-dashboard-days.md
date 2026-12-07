---
title: Dashboards read stored agent-task figures per project and day instead of every ended task
status: proposed (Andy picked AI-551 on 2026-12-05; accepted when its PR merges); amended by 0229 (CI green and review blockers from merged PRs)
date: 2026-12-07
amends: 0020 (dashboard agent-task figures read stored daily records, not the agent tasks), 0045 (dashboards are no longer only computed on read)
---

# 0227 — Stored dashboard figures per project and day

AI-624, split from AI-551: Dashboards you can trust (epic AI-532: UX overhaul). On project AI's dashboards four charts said "Partial: a read cap was reached": one project's dashboard read at most 500 ended agent tasks, and AI ends more than that in eight weeks.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record  | One `StoredRunDay` per project and UTC day (collection `dashboardDays`): cost (with unknown-cost reasons), tokens, turns and quota, the same by step and by ticket size, CI green on first try, review blockers, and the day's 5 costliest tasks (ticket ids; keys are looked up on read).                                                                                                                                                           |
| Source  | The agent tasks stay the source of truth. A record is derived: rebuilt from all the day's ended tasks, never added to, so it can't drift or count a task twice.                                                                                                                                                                                                                                                                                      |
| When    | A run-store write that ends a task, or changes an ended task's status, cost, usage, quota or metrics (the gate writes metrics after the task ends), marks its day dirty (`dirtyAt`): one small merged write, no read. A day with no record yet gets a mark-only document, which reads as missing. The run store is wrapped, as for ADR-0183, so every way a task ends is covered. A dashboard read rebuilds each dirty or missing day of its window. |
| Races   | Each record carries `readAt`, when its tasks were read. The store drops a write read earlier than the stored one, and keeps a `dirtyAt` set after the write's `readAt` (also a mark-only document's), in one transaction, so a mark that raced a rebuild, even a day's first, is not lost. Marks and reads compare instance clocks (synced; milliseconds apart).                                                                                     |
| Fill    | A dashboard read rebuilds at most 60 stale days of its window, newest first, 10 at once; one rebuild per project and day at a time per instance; after a failed rebuild that instance waits a minute before rebuilding that project again. Past 60 the rest keep their stale record (or none) and the figures say partial until a later read. No per-project build marker.                                                                           |
| Caps    | A day's rebuild reads at most 2,000 ended tasks; the run store counts every project's tasks toward it (its project filter runs in memory: a composite index would be a Terraform change), so a day with more than 2,000 tasks across all projects is incomplete for each project, and the dashboard says partial. One dashboard reads at most 182 records per project and rebuilds at most 60.                                                       |
| Failure | A failed mark is logged and never fails the task's own write; the day's next task end marks it again. A failed rebuild leaves that day out or stale and marks the figures partial for that read. A stored record that no longer parses reads as missing, so it is rebuilt.                                                                                                                                                                           |
| Sizes   | "By size" uses each ticket's size when the day was last rewritten.                                                                                                                                                                                                                                                                                                                                                                                   |
| Tickets | Ticket figures (stage counts, lead time, rework) stay computed on read; AI-625 stores them next.                                                                                                                                                                                                                                                                                                                                                     |

Why days, not weeks: a rebuild reads the whole bucket's tasks. A day holds about a seventh of a week's tasks, so each rebuild reads less, and the 2,000 cap is reached only past 2,000 tasks in one day. A dashboard sums at most 182 small records.

Why mark, not rewrite, on a task end (adversarial review of PR 656): a rewrite on every task end would read up to 2,000 task documents on the task's own write path, N times for a watchdog sweep ending N tasks. A mark is one small write; the reads happen once per dashboard read, however many tasks ended.

## Considered options

| Option                                 | Why not                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------- |
| Raise the 500-task read cap            | Each dashboard load reads every task record (prompt, plan, summary) in the window       |
| One record per project and week        | Each task end re-reads up to a week of tasks; one busy week passes the cap              |
| Counters added to on each task end     | A retried or duplicate report counts twice; a missed one is lost for good (as ADR-0183) |
| A slim stored copy of every ended task | A dashboard still reads one document per task: 5,000 reads for a busy window            |

## Consequences

- Good: a dashboard reads at most 182 small records per project for its agent-task figures, however many tasks ran; no chart is partial below 2,000 tasks a day across all projects.
- Good: nothing to migrate and no manual backfill; deleting the collection rebuilds it on the next reads.
- Good: an ended task costs one small update, off any read.
- Bad: a dashboard read can read and write: up to 60 day rebuilds, each up to 2,000 task documents of every project (the all-projects read does this per project). The first open of a 26-week window needs three reads to be complete.
- Bad: a dashboard read right after a busy day rebuilds that day from its tasks.
- Bad: a ticket's size change shows in "by size" only once that day is rewritten.
