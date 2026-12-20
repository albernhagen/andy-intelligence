---
title: Start an integrator task when an epic's last ticket merges
status: accepted
date: 2026-12-20
amends: 0298 (queued starts also hold an epic's integrator), 0164 (the epic-stage sync calls the integrator)
---

# 0352 — Start an integrator task when an epic's last ticket merges

AI-857. Each ticket of an epic passes its own checks, but nothing checked the merged epic as a whole. AI-856 added one end-to-end test command per project (`e2eCommand`); this ADR decides who runs it and when.

## Decision

- **Trigger.** The epic-stage sync (ADR-0164) calls a new hook when a write moves an epic to Done, or to Waiting for your check, because its last counted ticket reached Done. The hook starts the integrator for that epic. No polling and no scan of Done tickets.
- **The task.** A new run step, `integrate`, on the epic (`ticketId` is the epic): read-only, fast tier, 30 turns, 45 minutes, never retried on its own. Its procedure is `platform/procedures/integrate.md`; its result passes `IntegrateOutput` and becomes the run's summary and a comment on the epic. One per epic in flight; the oldest wins a race (ADR-0079).
- **Caps.** The post-deploy check's: agent tasks at once, the cap across projects, the quota brake and reserve, the spend cap, GitHub's API limit and pause. A start one of these refuses waits on the epic as a queued start (`queuedStep: "integrate"`, extending ADR-0298's field) with the wait reason `cap` in a comment and the status line. The scheduler pass that starts queued starts tries it again first.
- **Skips.** No e2e command, builds off, or one already waiting or in flight: nothing starts and nothing is written.

## Why

- Reusing the queued start gives "retry on the next scheduler pass" with no new store field or index: the `queued` ticket filter already reads only tickets with a waiting start.
- A run on the epic shows on the epic's task list and comments like any other task, so the result needs no new screen.

## Consequences

- Until the executor profile gives `integrate` a shell in the build sandbox, the command can't run: the step runs under `unlistedStep` (ADR-0224) and reports a `missing_tool` blocker. That edit is to kept paths, so Andy makes it (R-AI-857).
- A failed e2e verdict is a comment, not a Needs-you flag; a follow-up can decide what a failure should do.
- Turning `needsCheck` off on an epic waiting for its check moves it to Done and starts a second integrator for the same merges.
- Moving an epic to Done clears its queued start (ADR-0298), so Andy closing an epic whose integrator is still waiting drops that integrator.
