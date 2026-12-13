---
title: New instances load a stored ticket snapshot instead of reading every ticket
status: accepted
date: 2026-12-13
amends: 0028 (the six-hour full read runs from the stored full read), 0126 (the snapshot behind cached reads can start from a stored copy)
---

# 0302: Stored ticket snapshots

AI-903. Each instance kept each project's tickets in memory (AI-317) and read every ticket on its first call (about 1,000 to 1,400 documents for the AI project). Every merge deploys, and every deploy and every start from idle is a new instance, so Firestore reads grew with the number of deploys. Four deploys in 20 minutes on Dec 13 read about 37,000 documents and set off the reads alert. Andy asked (Dec 13) for a fix that doesn't depend on how often we deploy.

## Decision

| Topic     | Decision                                                                                                                                                                                                                                                                                                                                                                                |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record    | One `StoredTicketSnapshot` per project (collection `ticketSnapshots`): every ticket, the newest `updatedAt`, when every ticket was last read, when it was stored. Tickets are gzipped JSON split into parts of at most 900 KB (at most 8 parts).                                                                                                                                        |
| Load      | An instance with nothing in memory reads the stored copy (the head plus its parts, about 2 reads for AI) when its full read is under 6 hours old, then reads the tickets changed since its newest less 60 s, as a warm instance does.                                                                                                                                                   |
| Full read | Unchanged otherwise: every ticket is read when nothing usable is stored, or 6 hours after the stored full read. Each full read stores the result.                                                                                                                                                                                                                                       |
| Writes    | A warm instance stores its snapshot again after a change at most every 10 minutes, so a new instance reads at most about 10 minutes of changes. One transaction reads the head it replaces, writes the new parts and head, and deletes the replaced parts, so concurrent stores take turns and leave no parts behind; a load reads the head and its parts in one read-only transaction. |
| Failure   | A missing, unparseable or partial stored copy, or a store error, means a full read, as before. A failed store write is logged and not retried until the next save time.                                                                                                                                                                                                                 |

## Considered options

| Option                                   | Why not                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| Raise the alert only                     | Reads still grow with deploys (AI-890 does it as a stopgap)                              |
| Deploy in batches                        | Slower releases; idle restarts still read every ticket                                   |
| Keep one instance always running         | Costs money all the time; doesn't help deploys                                           |
| Store the snapshot in Cloud Storage      | No Firestore reads, but a new bucket and IAM grant (Terraform, Andy's apply) for 2 reads |
| One document per ticket, read by a query | That is the full read this replaces                                                      |

## Consequences

- Good: a new instance's first call costs a few reads, however many deploys a day.
- Good: nothing to migrate; deleting the collection means one full read per project on the next new instance.
- Bad: ticket text is stored a second time (same server-only access as the tickets).
- Bad: a warm instance writes up to about 2 small documents per project every 10 minutes while tickets change.
