---
title: The merge queue re-runs a red default branch's failed checks once before holding
status: proposed; amended by 0793 (with no PR queued too)
date: 2026-12-06
amends: 0154 (re-run once before the hold)
---

# 0220 — Re-run a red main's failed checks once

AI-595. Dec 6: `main` went red twice overnight on timing flakes (silent-buttons race, a mid-scroll screenshot). Each held every PR for hours until a fix was hand-merged. Andy, Dec 6: tests must be deterministic; a re-run that passes is not a fix.

## Decision

- **One round per tip commit.** When the queue would hold for `main_red` (ADR-0154), it first asks the code host to re-run each failed run of the failing required checks on main's tip (an Actions check run's id is its job's id: `POST …/actions/jobs/{id}/rerun`, the App's existing `actions: write`). The round is stored as `mainRerun` on the repo's queue record (tip, checks, outcome), apart from `mainRed`, so it survives the hold's release. One round per tip, so at most one re-run per check per commit; at most 20 checks a round (ADR-0028, ADR-0191).
- **Nothing merges onto that tip until the round settles.** A re-run reads as running, which ADR-0154 counts as not red; while `mainRerun` is `running`, a head judged mergeable onto that tip re-reads main's checks and waits (`main_rerun: <checks>`).
- **Red again:** the round is `failed` and the queue holds exactly as ADR-0154 says (its 30-minute note starts then). **Green:** the round is `passed`, the queue merges, and one `bug` ticket per check, "Make the `<check>` check deterministic", is filed in the repo's project (an open one gets a "Seen again" comment instead). The ticket says the re-run is not a fix and asks for the cause, never retries or skips.
- **Only the re-run's own result counts.** The round keeps the ids of the failed runs it replaced; while a listing still shows one of them (the host hasn't listed the new run yet), the check reads as running, never as red again.
- **The ticket before the outcome.** A passed round is filed first and marked `passed` after; a failed filing waits and the next event on the tip files it, so a pass on re-run is never left without a ticket.
- **Refused re-runs** (another app's check, a run still busy) aren't recorded: the queue holds at once, and the next check-run event on the tip tries again.
- Every managed repo gets it: the queue is the control plane's.

## Consequences

- A flake on main costs one job re-run (minutes) instead of hours of held PRs, and always leaves a ticket.
- A real break is held one re-run later than before.
- Flakes on main with no PR queued aren't re-run or ticketed (nothing is held); the next queued PR finds the round.
- Risk: [R-AI-595](../../security/risks/R-AI-595.md).
