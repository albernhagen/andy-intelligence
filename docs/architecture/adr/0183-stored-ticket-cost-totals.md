---
title: Each ticket's cost totals are stored when an agent task ends; roll-ups read them instead of every task
status: accepted
date: 2026-12-01
amends: 0020 (cost roll-ups over tickets read stored totals, not the agent tasks)
---

# 0183 — Stored ticket cost totals

AI-455: Ticket and epic cost shows tokens and paid apart from subscription, from stored totals (epic AI-454: Cost on tickets, epics and milestones). Andy, 2026-12-01: show token cost on each story, epic and milestone; he chose actuals first, then estimates, with stored totals.

## Context and Problem Statement

ADR-0020: Rollups computed with Firestore aggregation queries says cost roll-ups are computed on read, with no stored counters. An epic's cost reads every child's agent tasks on each load, so it stops at 50 tickets and says "partial". A milestone, the roadmap or a board card would need the same read for every ticket in the project on every load. An agent task record is large (prompt, plan, summary), so reading them all to add six numbers is the wrong cost.

## Decision Outcome

| Topic       | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record      | One `StoredTicketCost` per ticket that has a finished agent task: tokens in (input plus cache read and write), tokens out, paid dollars, subscription-equivalent dollars, finished tasks, tasks with unknown cost. Collection `ticketCosts`.                                                                                                                                                                                                                              |
| Paid        | A task on a pay-per-use provider (`claude-api`, `openrouter`) is paid: real money. Any other is a subscription task, priced at API rates (`cost.ts`): an estimate, never money spent. Unknown cost adds to neither and is counted, never shown as $0.                                                                                                                                                                                                                     |
| Source      | The agent tasks stay the source of truth. A record is derived: it is rewritten from all the ticket's tasks, never added to, so it can't drift or count a task twice.                                                                                                                                                                                                                                                                                                      |
| When        | After each run-store write that ends a ticket's task or changes an ended task's cost. The run store is wrapped, so every way a task ends is covered (report, watchdog, cancel, failed start). The wrapper gives an ended task with no `endedAt` one, because the first-read build finds past tasks by it.                                                                                                                                                                 |
| Races       | The store drops a write older than the stored record, in one transaction (`isStaleCost`): one that counts fewer finished tasks, or as many with more of them unknown. Finished tasks only grow in number and a cost only goes from unknown to known, so that write was read earlier.                                                                                                                                                                                      |
| First read  | A project with no build marker (`ticketCostBuilds/{projectId}`) is built once from its ended tasks, on the first roll-up read: at most 5,000 tasks, newest first. Reaching the cap marks the project incomplete. Readers on one instance share one build; each instance (Cloud Run runs up to 2) may build once, writing the same records.                                                                                                                                |
| Failure     | A failed rewrite is logged and never fails the task's own write; the ticket's next ended task rewrites it. A failed build is logged and tried again by a read at least a minute later, per instance.                                                                                                                                                                                                                                                                      |
| Reads       | A roll-up reads one project's records in one query (at most 2,000) plus its build marker. While either cap was reached, or the build failed, a roll-up totals each ticket it asks for that has no record from that ticket's own tasks and stores it (a ticket with no finished task too), at most 50 a read, and an instance reuses a total it filled for 5 minutes or until a task ends on the ticket; more than 50 missing shows "partial" until later reads fill them. |
| Ticket page | Unchanged: it totals the ticket's own tasks on read, so it also shows quota.                                                                                                                                                                                                                                                                                                                                                                                              |
| No store    | Without a store (tests, local dev) the records are kept in memory and rebuilt per instance.                                                                                                                                                                                                                                                                                                                                                                               |

ADR-0020 still holds for everything else: counts by stage and dashboards are computed on read.

### Consequences

- Good: an epic, a milestone or the board reads one small record per ticket, however many agent tasks ran. The epic's 50-ticket limit goes.
- Good: nothing to migrate and no manual backfill; deleting the two collections rebuilds them.
- Bad: a read (`GET …/epic`, MCP `status`) can write, once per project, when it builds the records.
- Bad: a project with more than 5,000 ended tasks at its first read, or more than 2,000 tickets with records, costs one extra read and write per missing ticket the first time a roll-up asks for it, and an epic with more than 50 such tickets shows "partial" until read again.
- Bad: each ended task costs one more task-list read and one transaction.
- Bad: a rewrite that fails after the last task on a ticket leaves that ticket's record stale until its next task. The log line names the ticket.

## Considered Options

| Option                                       | Why not                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Keep computing on read from the agent tasks  | Reads every task of every ticket on each board or roadmap load                                    |
| Counters added to on each task end           | A retried or duplicate report counts twice; a missed one is lost for good                         |
| Totals as fields on the ticket               | Every cost write would be a ticket write: history events, `updatedAt` conflicts with Andy's edits |
| One document per project holding every total | Firestore indexes each map field; thousands of tickets pass the per-document index limit          |
