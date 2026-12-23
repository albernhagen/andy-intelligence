---
title: Under all-clean, the merge queue takes every clean PR, whoever opened it
status: proposed (Andy approved AI-614 on 2026-12-07; accepted when he merges its PR), amended by 0372 (the App's baseline update PRs, with no ticket) and 0485 (PRs naming no ticket, through their owner ticket, also under low-risk)
date: 2026-12-07
amends: 0124 (who merges a session PR under all-clean), 0150 (a third way into the queue)
---

# 0223 — Under all-clean, the merge queue takes every clean PR, whoever opened it

AI-614. Dec 7 velocity pass (73 PRs merged Dec 4 to 7): PRs off the kept paths stayed open a median 9.9 hours while their checks took about 5 minutes. The gate queued only build agents' PRs. A clean session PR waited at `session_merge` ("clean: its session merges it") until its thread woke and called `merge_pr`; no PR merged between 06:00 and 13:00 UTC on any of three nights.

## Decision

- **Under merge mode `all-clean`, a clean session PR joins the repo's merge queue on its own**, with no `merge_pr` call. "Session PR": any PR into a repo of the project that isn't a build agent's (`agent/…`) or from a fork.
- **When it's offered:** the webhook, after the gate, when a delivery may have made it clean: the head's last required check passing (`checksRunning` false), or the PR made ready, reopened, labeled or unlabeled (`sessionPrsToOffer`). At most 3 PRs per check event.
- **What judges it:** the same `mergeVerdict` as `merge_pr` (`PullRequestMerger.autoOffer`), under the ticket's mode. It joins only when that mode is `all-clean` (a stricter epic or ticket override keeps it out), the PR is linked to its ticket in Ready for review, and the verdict is `merge`, a conflict to sync, or held by a red `main`.
- **Kept kinds still wait for Andy** (ADR-0124): they never pass the verdict. Every other mode leaves session PRs to `merge_pr` and Andy, as before.
- **Who asked:** the entry is queued as `system`, kind `merge_pr`. It has no caller to re-check at merge time, so its authority is the mode: the queue re-judges it, and drops it when the ticket's mode is no longer `all-clean` (`merge_mode_not_all_clean`). Its record says it merged "on its own under merge mode all-clean".
- **Dropped** (no longer clean, a failed check, a cap): a ticket comment as for `merge_pr`, saying it rejoins the queue on its own once clean again.
- **Cap** (ADR-0191): 60 automatic offers per project per hour per instance, taken before any read; each costs a few GitHub reads.
- **Board and MCP `status`:** a clean session PR under `all-clean` reads "clean: merges through the merge queue" (`merging`), not `session_merge`.
- **Threads:** a PR made ready for review is offered to merge. A thread that still means to push keeps its PR a draft (`ship-pr.md`).
- **Managed projects:** the same control-plane code; no baseline file. Their mode is `manual` until Andy saves one (ADR-0134), so nothing changes until he picks `all-clean`.

## Considered options

| Option                                | Result                                         |
| ------------------------------------- | ---------------------------------------------- |
| **Queue on the webhook (chosen)**     | Merges within minutes of the last green check  |
| Threads poll and call `merge_pr`      | Costs a session wake per PR; nights still idle |
| Scheduled sweep that offers clean PRs | New Cloud Scheduler job (infra); slower        |

## Consequences

- Good: a clean PR merges minutes after its last check, day or night; threads no longer hold a slot just to merge.
- Bad: a thread can't take a clean, ready PR back before it merges; it must keep work in progress as a draft. Risk: [R-AI-614](../../security/risks/R-AI-614.md).
