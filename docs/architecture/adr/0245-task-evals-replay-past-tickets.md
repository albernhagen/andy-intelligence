---
title: Task evals replay past tickets as real agent tasks that publish nothing, on the subscription only
status: proposed; amended by 0482 (cases run at once)
date: 2026-12-10
amends: 0086 (agent evals cover the review agents only)
---

# 0245 — Task evals replay past tickets as real agent tasks

AI-700: Task eval runner (epic AI-667, spike AI-672 in `docs/spikes/AI-672.md`). Agent evals (ADR-0086) test only the two review agents. Nothing measured whether a model version, effort level or procedure change made build, refine or fix tasks better or worse. Andy chose a tiny set (Dec 9): 5 cases, subscription only, no money, run by hand or when a model alias moves.

## Decision Outcome

| What    | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cases   | One JSON file each in `platform/evals/tasks/` on the platform repo's default branch (`TaskEvalCase`): step (build, refine or fix), project key, the commit the task started from, the known-good commit, the ticket as it stood, hidden test paths (for AI-701's graders) and, for a fix, the PR and the failed checks' logs. Read when a run starts and when each case starts. Reviewed repo data; the ticket inside is untrusted, as any ticket. |
| Runs    | Started from the web or MCP `start_task_evals`, owner only. One run at a time, at most 5 cases, one case at a time. Stored platform-wide (`TaskEvalRun`, `taskEvals/{id}`).                                                                                                                                                                                                                                                                        |
| Tasks   | Each case is a real agent task of its step on its own project (`RunService.startEvalCase`): the same prompt builder, route and effort, turn and time limits, executor, sandbox and project checks as a normal task. The run carries `evalCase`; it has no stored ticket (`ticketId` null). MEDI cases run in MEDI's repo with MEDI's checks.                                                                                                       |
| Publish | None. The context carries `eval.baseSha`; the executor checks it out and skips `publish`, so no push and no PR. The control plane refuses an eval task a push token. The report records status, failure cause, blockers, turns and cost on the run, and the eval run's case; no ticket, comment, retry or Needs-you flag.                                                                                                                          |
| Money   | Subscription routes on Claude Code only: a case whose route bills per use, or runs another agent tool, fails to start with the reason. No API key path.                                                                                                                                                                                                                                                                                            |
| Caps    | ADR-0191 (automatic spend needs a cap): 5 cases per run, one run in flight, the step's own limits, inside the global cap and (build, refine) the project's dial. Before each case the subscription's quota is read: at the 80% reserve the run stops and the cases not started are skipped, with the reason.                                                                                                                                       |
| Install | Dependencies install outside the sandbox from the checkout (ADR-0072), which trusts the default branch's install inputs. An eval build or refine must start from a commit on the default branch's history (checked before the install); an eval fix's red head has its install inputs compared with the default-branch commit it left from, instead of today's tip.                                                                                |
| Result  | Provisional until AI-701's graders: a case passes when its task finished with no failure, cap or blocker.                                                                                                                                                                                                                                                                                                                                          |

### Why through the control plane, not a workflow of its own

The spike suggested a dispatch-only workflow calling the executor. The executor takes its instructions only from the control plane (OIDC context), and a MEDI case needs MEDI's repo, token and checks. Starting each case as a control-plane task reuses all of that, keeps the web as the place it starts (web first), and measures the harness as it really runs.

### Consequences

- Good: a model, effort or procedure change can be measured on the real harness, on pnpm and Go, for subscription quota only.
- Good: eval tasks show in the task log and dashboards like other tasks.
- Bad: case prompts include the project brief as it is today, not as it was at the case's commit.
- Bad: an eval task holds a slot of its project's dial while it runs.
- Risk: [R-AI-700](../../security/risks/R-AI-700.md).
