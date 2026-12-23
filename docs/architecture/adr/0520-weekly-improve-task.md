---
title: "The weekly Improve task starts on the weekly review pass and proposes at most 3 fixes"
status: accepted
date: 2026-12-23
---

# 0520 — The weekly Improve task starts on the weekly review pass and proposes at most 3 fixes

AI-1117, part of epic AI-938. ADR-0513 defined the Improve run record and procedure; nothing started one.

## Decision Outcome

- A new agent task step, `improve`, with no ticket. The weekly review pass (every 6 hours on the watchdog queue, ADR-0221) also runs the Improve pass: no new scheduler or queue.
- One task per project per week. The week's record (`projects/{id}/improveRuns/{week}`, server-only) is created before the start, atomically, so two passes or instances start one task at most. A pass starts at most 3 across all projects.
- The start goes through the agent-tasks-at-once dial, the global cap and the spend caps, like any task, and is refused unless its route bills the subscription: no API key spend.
- Whatever blocks the start (the dial, a cap, the spend gate, a paused, disabled or repo-less project) is stored as that week's `skipped` record with its reason; nothing more starts that week. A week whose starts can't be counted (the record or the week's runs unreadable or over the read cap) starts none and is tried on the next pass.
- The result is checked against `ImproveOutput`: at most 3 fixes, each with evidence, the change, the expected signal, its scope (platform or project) and its paths. More than 3, or a field out of bounds, records the week as failed and keeps no fix.
- Each fix's repo is the platform's (`albernhagen/andy-intelligence`) for `platform` scope, else the project's first repo. Its paths on the kept list (ADR-0124) are stored as `keptPaths`: those PRs stay Andy's merge (ADR-0388's gate, unchanged).
- The task runs read-only on the executor (profile `unlistedStep`, ADR-0224). Publishing up to 3 branches and PRs from one task needs an executor change in a protected path; it is a follow-up, and until then fixes are stored as proposals with no PR.

## Consequences

- Improve spends at most one task's subscription quota per project per week, and nothing when the dial or caps are full.
- Change records (ADR-0507) still read one `expectedSignal` per run; per-fix records come with the executor follow-up.
