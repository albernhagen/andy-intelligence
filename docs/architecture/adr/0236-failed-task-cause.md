---
title: A failed agent task stores its cause, by fixed rules, on the task and its ticket's Needs-you reason
status: proposed
date: 2026-12-08
---

# 0236 — A failed agent task stores its cause

AI-653: Classify every failed agent task by its cause (epic AI-651: Make failed agent tasks fix themselves). Andy, 2026-12-08, on MEDI-12: "in the UI, I don't know what is wrong nor is there really a way to fix it. My only CTA is to start the build task again which would fail every time."

## Context and Problem Statement

A failed task was only `task_failed` or `platform_failed` (ADR-0177). MEDI-12's build failed twice because the executor refused a change over the 5 MB patch cap; the ticket offered a restart that repeats the refusal. Nothing could tell the platform's faults (executor limits, sandbox blocks) from the ticket's (failing checks, too big for its turns). AI-654 acts on the cause; it needs the cause first.

## Decision Outcome

| Topic             | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Causes            | `FailureCause` (contracts): `executor_limit`, `sandbox_blocked`, `setup_failed`, `checks_failed`, `turn_limit`, `timeout`, `quota`, `result_rejected`, `runner_lost`, `unknown`.                                                                                                                                                                                                                                                                                                                                              |
| Platform's fault  | `executor_limit` and `sandbox_blocked` when matched in the executor's or control plane's own reason (`Run.error`, or the report it wrote with `platformFailure`); any cause with `platformFailure`. Matched only in the agent's report or check output, they are hints: worded as such, restart kept (R-AI-653).                                                                                                                                                                                                              |
| Classifier        | `classifyFailure` (`packages/domain/src/failure-cause.ts`): fixed patterns, no model call. A lost runner, then the watchdog's deadline; then the executor's or control plane's reason (`Run.error`), the report (`summary`) and the build's failed checks' output, each source in turn against the rules (loose words such as "quota", "rate limit", "timed out" only in the executor's reason); a failed check or a sync/fix `checks_failed` / `not_fixed` outcome with no rule matching is `checks_failed`; else `unknown`. |
| Bounded, inert    | Each source read up to 20,000 characters, lines up to 2,000; patterns are plain alternations. Task text is only matched, never followed.                                                                                                                                                                                                                                                                                                                                                                                      |
| New stored fields | `Run.failure` (`{ cause, evidence, platform }`, null by default) when a task fails (report, watchdog end, lost lease). `RunNeedsYouReason.failure` (optional) beside it; a platform cause stores the kind as `platform_failed`. `evidence` is one line, at most 200 characters. Additive: no schema version bump.                                                                                                                                                                                                             |
| Words             | `needsYouAdvice` gives a headline and next step per cause (unknown and older reasons keep ADR-0177's), and `failure` itself. The ticket page and inbox show "Cause: <label>" and the evidence line as plain text; a platform cause never offers a restart. Email (headline) and MCP `status` / `list_needs_me` (`needsYou.failure`), `get_run` (`failure`) say the same.                                                                                                                                                      |
| Not changed       | The retry policy (one automatic retry, then Needs-you) and what Andy can do next: acting on the cause is AI-654.                                                                                                                                                                                                                                                                                                                                                                                                              |

### Consequences

- Good: Andy sees why a task failed and whose fault it is; AI-654 has a stored cause to act on.
- Bad: patterns can misread an agent's words (e.g. a summary that mentions "permission denied"). The executor's own reason is read first, the agent's words never make it the platform's fault, and the evidence line shows what matched.
- Bad: `evidence` is untrusted task text: one line, capped, shown as plain text only.
- Not done: the automatic retry still runs once for a platform cause (AI-654 decides what each cause does).
