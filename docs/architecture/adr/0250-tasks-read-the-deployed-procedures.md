---
title: Agent tasks read their procedure and result schema at the deployed control plane's commit
status: proposed
date: 2026-12-10
amends: 0054 (where a step's procedure and schema come from), 0098 (the local runner's platform commit)
---

# 0250 — Agent tasks read the deployed control plane's procedures

AI-729: Agent tasks use the deployed control plane's result schema (epic AI-723, process review Dec 10). Three refine tasks (AI-696, AI-697, AI-698) lost their results on Dec 9 with `Unrecognized key: "blockers"`. PR 700 had merged four minutes earlier and added `blockers` to the result schemas, and deploys were failing for two hours. The executor read each step's procedure and schema at `main` (the workflow's own commit); the older control plane checked the result. Claude Code's `--json-schema` already holds the agent to the schema it is given, so a check inside the task would not have caught this.

## Decision Outcome

| What          | Decision                                                                                                                                                                                                                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Commit        | The deploy builds the image with `PLATFORM_SHA` (its `github.sha`). The control plane sends it as `procedureSha` in every task's context (40 hex characters, else null).                                                                                                                                     |
| Actions       | The executor checks `procedureSha` again, then downloads only the step's procedure and schema at it (`raw.githubusercontent.com`, as data; no `actions/checkout`, so nothing there can run) and builds the prompt and `--json-schema` from there. The profile and scripts stay at the workflow's own commit. |
| Fallback      | No commit named (local development, an image built before this) or a failed download: the workflow commit's procedures, as before, with a warning in the task log.                                                                                                                                           |
| Local runner  | Fetches and checks out the platform at `procedureSha` when named (procedures, schemas, profile and scripts: all from the commit the control plane runs); else the default branch, as before (ADR-0098).                                                                                                      |
| Managed repos | Nothing to carry: they call the same executor workflow and report to the same control plane.                                                                                                                                                                                                                 |

### Consequences

- Good: a task's result is checked against the schema it was given, even while a merge waits to deploy or after a rollback.
- Good: procedure changes reach tasks when the control plane that reads their results ships, not before.
- Bad: a procedure-only fix takes effect only after a deploy.
- Risk: [R-AI-729](../../security/risks/R-AI-729.md).
