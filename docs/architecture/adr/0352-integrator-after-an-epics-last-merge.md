---
title: The integrator runs an epic's e2e command after its last ticket merges
status: proposed (accepted when Andy merges AI-857's PR)
date: 2026-12-20
amends: 0164 (epic stage follows its tickets), 0298 (queued starts)
---

# 0352 — The integrator runs an epic's e2e command after its last ticket merges

AI-857. Each ticket of an epic passes its own checks, but nothing runs the project's end-to-end tests once all of them are on the default branch together. AI-856 stored the command (`e2eCommand`); nothing ran it.

## Decision Outcome

- **Trigger.** The epic-stage sync (ADR-0164) calls a new hook, `onAllMerged`, when its write moves an epic to Done or to Waiting for your check because its last counted ticket reached Done (merged). Once per such move; Andy closing an epic that waited for his check doesn't call it again. A hook error never fails the ticket write.
- **Task.** A new run step, `integrate`, on the epic: read-only, the `reviewing` step group (legacy tier `fast`), 30 turns and 45 minutes, never retried. It follows `platform/procedures/integrate.md` and runs `e2eCommand` once on the latest default branch. Its result must pass `IntegrateOutput` (`pass`, `fail` or `not_run`); it becomes the run's summary and, through the run report, a comment on the epic. A result that fails the schema fails the run.
- **Caps.** The project's dial, the cap across projects, GitHub's API limit, the spend cap, the quota reserve (ADR-0248: a subscription route at its pause level) and pause apply as for other tasks. When one blocks the start, the epic stores `queuedStep: "integrate"` (the ADR-0298 field, one more value), gets one comment "Integrator waits: cap (…)", and its status line reads "Integrator waits: cap". Every scheduler pass runs queued starts first (`startQueued`): Andy's queued starts, then, unless one of them stopped on a cap, the waiting integrator starts; started, it leaves the queue. The wait leaves the epic's Needs-you flag alone.
- **Skipped** (logged, nothing stored): no e2e command, builds off, no repo, no usable claude-code route, or an integrator already in flight for the epic.

## Consequences

- One more run step and one more `queuedStep` value; no new store field or index.
- The executor runs a step it doesn't list read-only with Read, Glob and Grep (ADR-0224), so until `platform/executor/profile.json` and `claude-executor.yml` give `integrate` Bash in the build sandbox, and the context job re-checks the command as it does check commands, every integrator task reports `not_run` with a `missing_tool` blocker. Those are kept paths: Andy's change. The start isn't held behind a flag until then: each such task is one read-only task per finished epic, under the caps and quota reserve above, and the trigger is already in place when the executor change lands.
