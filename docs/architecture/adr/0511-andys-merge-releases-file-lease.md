---
title: A PR waiting only for Andy's merge releases its file lease
status: proposed (accepted when Andy merges AI-1182's PR)
date: 2026-12-23
amends: 0307 (when a lease is released)
---

# 0511 — A PR waiting only for Andy's merge releases its file lease

AI-1182. On Dec 23 auto-build stalled again with free slots: four agent PRs (1076, 1078, 1079, 1080) were green and waited only for Andy's merge, and their file leases (ADR-0307) held back every Ready ticket that touched one of their files. Narrowing a lease to the PR's changed files (AI-1168) helped, but one of those PRs alone changed 86 files. Andy merges when he can, so a lease held until then idles the queue for hours.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release | When the merge gate records that an agent PR waits only for Andy's merge (`your_merge`: checks green, no finding, no conflict, and held only by what Andy settles: a protected path, a spike's other files, manual or epic merge mode, a kept or high-risk path, an accepted label), it releases the ticket's file lease. |
| Keep    | A PR that waits on anything the platform settles (failed or running checks, a review finding, a draft, an update from main, a red main) keeps its lease, as before.                                                                                                                                                       |
| Retake  | A released lease is not taken again: a later fix or update from main runs without one, as fix and sync tasks always have.                                                                                                                                                                                                 |
| Errors  | A failed release is logged; the gate's assessment goes on. The lease then expires or goes when the PR merges or closes.                                                                                                                                                                                                   |

## Considered options

| Option                                       | Why not                                                                                                                      |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Dispatch skips leases of PRs waiting on Andy | Same effect, but every reader (dispatcher, dry run, epic waits, lease take) needs each holder's runs; one release is simpler |
| Keep the lease until merge (ADR-0307)        | Idles auto-build for as long as Andy's merges wait                                                                           |

## Consequences

- Good: PRs waiting on Andy never hold back other builds, whatever they change.
- Bad: a later build may edit the same files, so one of the two PRs may conflict once the other merges. The update-from-main task (ADR-0246) resolves it, and Andy may see the second PR come back for his merge after an update.
