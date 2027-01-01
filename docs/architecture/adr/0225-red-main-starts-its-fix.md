---
title: A red main starts its own fix task
status: proposed; amended by 0793 (with no PR queued too)
date: 2026-12-07
amends: 0220 (a failed re-run starts a fix)
---

# 0225 — A red main starts its own fix task

AI-615. Dec 7 velocity pass: `main` was red 21.9 of 47.6 hours (Dec 5 to 7), mostly two stretches of 10.3 and 9.2 hours while Andy was away. The queue re-ran the failed checks once (ADR-0220), held every merge (ADR-0154), commented after 30 minutes (ADR-0199), but nothing started a fix. ADR-0219 already lets a fix PR merge while main is red.

## Decision

- **Trigger:** the merge queue's re-run round on main's tip settles `failed` (ADR-0220). Each try at filing is claimed on the round (compare-and-set, `fixTries`), so concurrent judgements file once; a failed filing is tried again by a later judgement after 2 minutes, at most 3 tries. One fix per red commit.
- **Ticket:** one `bug` ticket, "Fix main: `<check>` is red", in the queue head's project: agent worker, size S, links to the failing check pages, plain check names only, a `Repo:` line, EARS criteria (the checks pass on main; nothing skipped or retried). Moved to Ready, then its build starts (reaching Ready may dispatch it first). Stored on the round as `mainRerun.fix`.
- **Caps (ADR-0191):** one open fix ticket per repo (a new red commit comments on it instead); at most 3 per repo per rolling 24 hours. Cap reached, or the build can't start for a reason other than no free slot: the ticket is flagged Needs-you (`main_red_fix`) with the check link and a Start fix build button. No free slot: it waits in Ready for the dispatcher. A failed build flags like any build.
- **Merge:** the fix PR is cut from `main`, so it contains the red tip and merges by ADR-0219 under the project's merge mode.
- **Recovery:** when the queue next judges a merge onto a tip whose required checks all passed while the fix is open and its PR isn't merged, the ticket gets one "Main recovered" comment.
- Every managed repo gets it: the queue is the control plane's.

## Consequences

- A real break on main gets a fix task within minutes of the re-run, day or night.
- Like the re-run, it runs only while a PR is queued (an empty queue judges nothing).
- Three failed filings in a row leave that commit without a fix (logged); the next red commit or Andy starts one.
- Risk: [R-AI-615](../../security/risks/R-AI-615.md).
