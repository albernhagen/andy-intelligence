---
title: A file lease holds a Ready ticket back only when both name known paths
status: proposed (accepted when Andy merges AI-1002's PR)
date: 2026-12-20
amends: 0307 (which leases block; In flight checks and lists leases)
---

# 0335 — A file lease holds a Ready ticket back only when both name known paths

AI-1002. On Dec 20 project AI had free agent task slots and nothing running, yet auto-build started nothing from about 02:30 UTC: every Ready ticket was skipped as `touches_overlap`. No lease was broken. Seven open agent PRs held leases (ADR-0307), some on broad paths (`docs/architecture/`, `docs/features/...`), and many Ready tickets listed touches that aren't paths ("scheduler", "merge path", "project config schema"). The overlap rule (ADR-0080) reads an unknown list (empty, or any entry outside the safe path subset) as overlapping everything. For builds in flight that only delays a ticket by one build; for leases, which last until a PR merges, it held those tickets back for as long as any agent PR stayed open. Board → In flight said a ticket "starts now" because its dry run (`nextUp`) never checked leases.

## Decision

| Topic   | Decision                                                                                                                                                                                                                                                  |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Block   | A lease holds a ticket back only when the ticket's touches and the lease's paths are both known paths and they overlap (`blockingLease`). The same rule applies when a build takes its lease, so a dispatcher start is never refused for an unknown side. |
| Unknown | A ticket with unknown touches still waits for every build in flight (ADR-0080, `blockingRun`). A build with unknown touches still takes a lease, which is listed but holds nothing back.                                                                  |
| Preview | In flight's queue (and the digest's next-up, which shares `nextUp`) checks leases and the lease cap in the dispatcher's order and names the holder and its paths. If the leases can't be read, the queue says it couldn't be read rather than guess.      |
| Visible | Board → In flight and MCP `list_in_flight` list the held leases: ticket, paths, when taken, and whether the lease can hold a ticket back.                                                                                                                 |

## Considered options

| Option                                                              | Why not                                                                                                                                                            |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Narrow an unknown lease to the PR's changed files when the PR opens | Fixes only the lease side; the Dec 20 stall came from Ready tickets with prose touches, which would still overlap every lease. Also adds a GitHub read per PR open |
| Rewrite vague touches on Ready tickets                              | Dozens of tickets by hand, and refine keeps writing prose; the rule has to hold whatever touches say                                                               |
| Keep unknown overlapping everything                                 | A leased PR open for days stalls auto-build for days                                                                                                               |

## Consequences

- Good: an open PR with a lease no longer stalls every Ready ticket whose touches are vague or empty; those tickets wait only for builds in flight, as before ADR-0307.
- Good: In flight shows the real blocker and every held lease, so a stall can be read from the web.
- Bad: a ticket with unknown touches can start while an open PR edits the same files. The conflict shows up as a merge conflict, which the update-from-main task resolves (ADR-0246), the same as before ADR-0307.
- Bad: one more read of the project's lease record per In flight page read (shared with the dry run, so one read).
