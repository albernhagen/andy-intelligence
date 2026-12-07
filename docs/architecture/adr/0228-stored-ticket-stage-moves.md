---
title: Dashboards read each changed ticket's stored stage moves instead of at most 200 histories
status: proposed (Andy picked AI-551 on 2026-12-05; accepted when its PR merges)
date: 2026-12-07
amends: 0020 (dashboard ticket figures read stored stage moves, not every history)
---

# 0228 — Stored ticket stage moves for the dashboards

AI-625, split from AI-551: Dashboards you can trust (epic AI-532: UX overhaul). Tickets by stage, lead time and rework replay the stage moves of each ticket changed in the window. One dashboard read at most 200 ticket histories (one query each), kept per instance (AI-318), so a busy project's ticket figures said "partial", and every new instance read them all again.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Record  | One `StoredStageMoves` per ticket (collection `ticketStageMoves`): its `stage_changed` moves (event id, from, to, time; the newest 500), the ticket's `updatedAt` they were read at, and when.                                                   |
| Valid   | While the ticket's `updatedAt` equals the record's and the record was read at least 1 second after it. A stage move always changes the ticket; a read in the same second as the change may have missed a second write with the same `updatedAt`. |
| Reads   | A dashboard asks for every ticket changed in its window (at most 2,000 per project): the instance cache first (AI-318, unchanged), then the store by id (batched reads), then the history of each ticket with no valid record.                   |
| Writes  | Each history read is stored for the next reader, whichever instance. No hook on ticket writes: a stale record is simply not valid, so nothing can drift.                                                                                         |
| Caps    | 2,000 tickets asked and 2,000 histories read (25 at once) per dashboard read; past either, the ticket figures say partial.                                                                                                                       |
| Failure | A failed store write is logged; the next read reads those histories again. A stored record that no longer parses reads as missing.                                                                                                               |

## Considered options

| Option                                       | Why not                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| Raise the 200-history cap only               | Every new instance (deploys, scale-out) reads every changed history again             |
| Daily records of moves, written on each move | Needs a hook on every stage write and a one-time build per project from every history |
| Query records by last move time              | Needs a new composite Firestore index (Terraform, Andy's apply)                       |

## Consequences

- Good: a 1,000-ticket project's dashboard is complete; after the first read anywhere, a reader on any instance reads one small record per changed ticket instead of its history.
- Good: nothing to migrate; deleting the collection rebuilds it on the next reads.
- Bad: a dashboard read can write, once per ticket whose record is missing or stale.
- Bad: a ticket moved more than 500 times keeps only its newest 500 moves.
