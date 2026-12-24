---
title: Fix tasks may push to a ticket's session PR branch
status: proposed (accepted when Andy merges AI-1143's PR)
date: 2026-12-24
amends: 0178 (where a fix task pushes), 0475 (its note that fixes reach only `agent/` branches)
---

# 0560 — Fix tasks may push to a ticket's session PR branch

AI-1143. A fix task (ADR-0178) pushed only to a build's `agent/<KEY>/<run>` branch, and an update from main (ADR-0246) also to a session's. A thread's PR with a red check waited on its thread, or was rebuilt from main (ADR-0475). Andy decided (Dec 24, inbox walk): fix tasks may push to PRs opened by sessions, when the PR belongs to a ticket.

## Decision Outcome

The executor's context check and `publish fix` accept a fix task on a session branch: `claude/<name>`, or `<KEY>/<name>` whose key is the run's ticket. Everything else about the fix is unchanged: a run context only from the control plane (OIDC), the ticket, PR number and head in it, the same sandbox and protected-path checks, one commit on the head the task started from, pushed without force (a thread that pushed meanwhile wins), the per-PR caps.

Not decided here: updates from main to App branches (`baseline/`, `agent-rules/`, `improve/` …). An App PR merges on its own only while every commit is the App's own and signed by GitHub (ADR-0485); a pushed merge commit isn't, so a sync would hand each synced App PR to Andy. The App replaces stale PRs instead (ADR-0231, AI-1042).

The control plane starting these tasks for a ticket's linked session PR is AI-1226 (no kept path).

### Consequences

- Good: a red thread PR can be fixed by the platform without the thread, once AI-1226 lands.
- Bad: a fix can land on a branch a thread is still working on; the unforced push and the thread's own fetch-and-merge rule keep both sides' work. Risk [R-AI-1143](../../security/risks/R-AI-1143.md).
- One in, one out: no new step, setting or reason; one branch rule widened.
