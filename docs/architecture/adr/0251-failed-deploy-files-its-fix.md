---
title: A failed deploy on main files its own fix
status: proposed
date: 2026-12-10
amends: 0225 (the red-main fix cap is shared with deploy fixes)
---

# 0251 — A failed deploy on main files its own fix

AI-726. On Dec 9 the deploy workflow failed on five `main` commits in a row (19:25 to 21:37 UTC) at its image scan, and nothing noticed: the red-main fixer (ADR-0225) acts on failed required checks, and the deploy is not a required check. The deploy's own report (ADR-0114) never arrived either, because the run stopped before its deploy job.

## Decision

- **Signal:** the code host's signed `workflow_run` event, not the deploy's report. It counts when the workflow file is `.github/workflows/deploy.yml` (every `cloud-run` project has it from the baseline), the run is on the repo's default branch, it was started by `push` or `workflow_dispatch` (neither can come from a fork), the project's deploy kind is `cloud-run`, and it is the event's first delivery. `failure` and `timed_out` fail; `success` succeeds; anything else is ignored.
- **Ticket:** one `bug` ticket, "Fix deploy: `<job>` failed", in the repo's project: agent worker, size S, a `Repo:` line, the run's link (built from the repo and run id) and each failed job's page (check runs of that run only, plain names), fixed instructions (no skipped scan, no break-glass input, a cause outside the repo is reported as a blocker), EARS criteria. Moved to Ready and its build started, as ADR-0225.
- **One per failure streak:** the ticket is kept on the repo's merge queue record as `deployFix` (compare-and-set). While it is open (not Done, Cancelled or Verifying), a further failure comments on it. Two failures at once: one claims the filing; a claim older than 2 minutes may be taken over. A record lost while the ticket is open: the open ticket is found and reused.
- **Caps (ADR-0191):** deploy fixes share the main fixes' cap, 3 per repo per rolling 24 hours, counted over both kinds. Past it, or when the build can't start for a reason other than no free slot: Needs-you `deploy_fix` with the run's link and a Start fix build button (AI-656 `CAUSE_RULES`).
- **Recovery:** the first successful deploy after a failure comments on the ticket once (one record read per good deploy). Red again before the fix lands re-arms the note.
- Every managed `cloud-run` project gets it: the webhook and the record are the control plane's.

## Consequences

- A broken deploy gets a fix task within a minute of the failed run.
- A success read costs one queue record read; a failure also lists the project's tickets (rare).
- An out-of-order delivery (an older run's failure after a newer success) files a ticket that the next good deploy notes as recovered.
- The ticket text carries job names from the code host; only plain names pass. Risk: [R-AI-726](../../security/risks/R-AI-726.md).
