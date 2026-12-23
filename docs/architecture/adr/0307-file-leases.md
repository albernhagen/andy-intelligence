---
title: A ticket's build holds a file lease on its touches until its PR merges or closes
status: accepted, amended by 0335 (a lease blocks only when both sides name known paths) and 0511 (a PR waiting only for Andy's merge releases its lease)
date: 2026-12-13
amends: 0080 (overlap also counts tickets whose PR is still open, not only builds in flight)
---

# 0307: File leases from a ticket's touches

AI-847. Conflict-aware dispatch (ADR-0080) only compared a Ready ticket with builds in flight. Once a build ended and opened its PR, an overlapping ticket could start and edit the same files while that PR waited for review, which ends in a conflict on merge. The overlap check also ran after the run was created and compared run lists twice, which relies on both schedulers seeing each other's run.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                                                                                                                                                            |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record  | One `FileLeaseState` per project (collection `fileLeases`): each lease names its ticket, its paths (the build's `touches`) and when it was taken. At most 50 leases per project; at the cap the dispatcher waits (`touches_overlap`) rather than start a build whose lease would be refused.                                                                                        |
| Overlap | ADR-0080's rule (`overlaps`): two paths overlap when one is a prefix of the other at a `/`, or a glob matches. Empty or unsafe touches lease the whole repo.                                                                                                                                                                                                                        |
| Take    | `RunService.start` takes the lease when a build starts, after the slot checks. A write is a compare-and-set on the record's `version` (one Firestore transaction), so two schedulers can't both take overlapping leases: the loser re-reads and sees the winner's lease. A ticket's own lease is renewed, never blocked by itself.                                                  |
| Refuse  | A dispatcher start whose lease is refused fails like a lost race (`run_limit`), and the dispatcher skips tickets that overlap a held lease (`touches_overlap`). Andy's start and the watchdog's retry run without a lease, and the start comment names the ticket holding the overlapping one (ADR-0080: overlap is Andy's call).                                                   |
| Release | When the ticket's PR into the default branch merges or closes (webhook or the hourly PR sweep), when its build ends without a PR (failed, cancelled, or no PR) with no retry in flight and the ticket not in Ready for review (an earlier PR is still open), or when the start itself fails after taking it. A lease older than 7 days expires, so a lost release only delays work. |

## Considered options

| Option                                        | Why not                                                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| One document per path, created only if absent | Prefix overlap needs every lease read anyway; a query in a transaction doesn't lock paths that don't exist yet |
| Keep comparing runs in flight only            | Misses open PRs, the case this ticket is for                                                                   |
| Refuse Andy's own start too                   | Changes ADR-0080's rule that overlap is Andy's call; a stuck lease would then block him for up to 7 days       |

## Consequences

- Good: no two automatic builds edit overlapping paths while either's PR is open.
- Good: a new collection with no queries: no index, nothing to migrate; deleting it drops every lease.
- Bad: a ticket whose PR stays open blocks overlapping Ready tickets until it merges, closes or 7 days pass.
- Bad: a ticket cancelled, archived or moved to Done by hand releases nothing; its lease holds until its PR closes or 7 days pass.
- Bad: one record per project serialises lease writes in that project (a few per build).
