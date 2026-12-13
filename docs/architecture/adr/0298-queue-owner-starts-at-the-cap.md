---
title: Andy's start queues when no agent task slot is free
status: proposed (accepted when Andy merges AI-899's PR)
date: 2026-12-13
amends: 0079 (run caps), 0191 (owner starts skip per-ticket caps), 0285 (old plan flags)
---

# 0298 — Andy's start queues when no agent task slot is free

AI-899. Andy pressed Start build on a Needs-you ticket and got "the cap on agent tasks across all projects is reached: limit: 4". The caps (ADR-0079, ADR-0248) are right, but refusing his start is a dead end (AI-473, AI-656): he can only wait and press again. The ticket also carried a flag from the removed plan approval (ADR-0285), which asked him for a step that no longer exists.

## Decision Outcome

- **A start at a full slot queues.** When Andy's start (web, REST, MCP `build` / `refine`) is refused only because the project's dial or the cap across all projects is full, the ticket stores `queuedStep` (`refine` or `build`) and `queuedAt`, its Needs-you flag clears (the start is his answer to it), a comment records it, and the answer is `202 { queued }` with "Queued: the build task starts when an agent task slot frees". Every other refusal (builds off, not Ready, routing) still fails with its reason.
- **Queued starts go first.** Every dispatch event (a task ends, a move to Ready, …) starts the project's queued starts, oldest first, before syncs, fixes and auto-build, with Andy's start rules (no per-ticket run caps; dials, spend caps and quota still apply), in every project, auto-build on or off. A run's end at the global cap already offers the slot to other projects (AI-91), so a queued start anywhere is reached. A queued start that can no longer run leaves the queue and flags the ticket `start_failed` with the reason.
- **Starting it, Done and Cancelled clear the queue.** The ticket page and board show "Queued: …" as its status line.
- **Old plan flags settle themselves.** Autopilot's task pass clears a `plan_review` or `plan_rejected` flag with a comment; a ticket in In progress whose Ready checklist is met goes back to Ready, where auto-build takes it under its usual caps. It is not queued as Andy's start, so no per-ticket cap is skipped for spend nobody asked for. It is a clean-up, not a decision, so it isn't in the Autopilot log. The Needs-you box no longer repeats the stored "A plan waits for your approval".

## Consequences

- A start never fails for lack of a slot; nothing extra spends, since the queued task runs under the same caps.
- Two ticket fields (`queuedStep`, `queuedAt`); older documents read null. The store reads queued tickets by a single-field inequality on `queuedAt` (automatic index), one small query per dispatch event.
- Queued starts can't be cancelled on their own yet; cancelling or finishing the ticket clears them.
