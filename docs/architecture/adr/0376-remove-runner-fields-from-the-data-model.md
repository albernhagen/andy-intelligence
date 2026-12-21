---
title: Remove the runner schemas, local-run fields and lease check; old records still read
status: proposed (accepted when Andy merges AI-926's PR)
date: 2026-12-21
amends: 0294 (stored local runs no longer keep their local-run fields or lease check)
---

# 0376 — Remove the runner schemas, local-run fields and lease check; old records still read

AI-926, follow-up to AI-830. ADR-0294 removed the local runner from the control plane but kept two things so a stored in-flight local run could end: the `localRun` field on runs and the lease check (`POST /runs/:runId/lease`). AI-830 then deleted the runner app and its store. What was left, the runner entity and its wire schemas, `localRun` on `Run`, the lease and runner-away queued checks, the heartbeat and lease code in the run service, and the code that wrote the `task_lost` reason and the `runner_lost` cause, had no caller. No local run has started since ADR-0294 (2026-12-11), and a local run's lease was 5 minutes, so none is in flight.

## Decision Outcome

- **The runner schemas go.** `Runner`, `RunTokenGrant`, `LocalRunRecord`, `RUNNER_LIMITS`, the mint and claim schemas and the heartbeat schemas are deleted. The run callback schemas the Actions executor uses (`RunContextResponse`, `RunReportRequest`, `RunReportResponse`) move unchanged to `entities/run-callbacks.ts`.
- **`Run.localRun` goes, read-tolerant.** `Run` is a non-strict schema, so a stored run that still carries `localRun` reads without error and the field is dropped; the next write of that run leaves it out. No upgrader or schema version is needed.
- **The lease and runner-away checks go.** Their queued-check kinds, task URLs and the lease route are removed. A lease task still on the queue would get `404` and the queue gives up after its retries. A stored run still marked in flight ends at its deadline check like any run with no executor to ask.
- **`task_lost` and `runner_lost` stay as history-only values.** Nothing writes them now, but stored ticket reasons and run failures may hold them, and removing an enum value would make those records fail to read. They keep their words, like `plan_review` after ADR-0285. The `task_lost` next step no longer names the removed Runs on setting.
- **Per-ticket run caps** count runs with an executor. An old local run no longer counts, which can only allow one more run on a ticket that had one.

## Consequences

- One less field on every run, two fewer queued-check kinds and one fewer public route.
- Removing `task_lost` and `runner_lost` later needs an upgrader that rewrites stored records first.
