---
title: A PR's preview deploy report starts one preview check of an agent PR's head
status: proposed
date: 2026-12-22
amends: 0424 (who starts the preview-check task)
---

# 0458 — A PR's preview deploy report starts one preview check of an agent PR's head

AI-879. ADR-0424 built the `preview-check` task (AI-878) and left who starts it to a later ticket. Nothing told the control plane a preview was up: deployment reports were accepted only from `deploy.yml` and `release.yml` on `main` (ADR-0019, AI-180).

## Decision

| What            | Decision                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Report          | After a deployed, smoke-tested preview, `preview.yml` sends `report-deployment` phase `preview`: PR, head commit, tagged URL. Only when the repo has `GCP_PREVIEW_CHECK_SA` (the check's identity, ADR-0386), so a project without previews or without the check set up sends nothing.                                                                                                     |
| Entry point     | `POST /deployments/preview` (`apps/api/src/preview-reports.ts`). The job's Actions OIDC token must be the repo's own `preview.yml` on `refs/pull/<n>/merge` with event `pull_request`, for an enabled registered project. The body's PR must be the token's. 1 KB body, 20 verified reports a minute per instance. It records nothing but the ticket's request.                            |
| Trust           | The PR's branch can change the workflow, so the body is untrusted. A check is requested only when the URL is that PR's `pr-<n>` tag on `run.app`, the code host says the PR is open, same-repo and at the reported head, and the PR's ticket had a build run that succeeded and opened that PR. A human's PR, a fork, an older head or another URL starts nothing (`PreviewCheckReports`). |
| Request         | Kept on the ticket (`previewCheck`): URL, service, PR, head, checks so far. A newer head replaces it with a count of 0, so a check still waiting for the old head is dropped.                                                                                                                                                                                                              |
| Caps            | The run counts against the project's dial and the global cap, waits at the quota reserve, the spend cap and a pause, and one runs per ticket at a time. A held check queues on the ticket (`queuedStep: "preview-check"`) and starts on the next scheduler pass, which runs when a task ends.                                                                                              |
| Per head        | At most 3 checks per head (`PREVIEW_CHECKS_PER_HEAD`), counted when one starts. The report after the third flags Needs-you once (`preview_check_cap`, action: open the PR); a new push clears the flag.                                                                                                                                                                                    |
| Failure         | A failed check is neither retried nor flagged; its ticket comment says why, and the next push asks again.                                                                                                                                                                                                                                                                                  |
| Verdict         | Checked with `previewCheckVerdictFor` against the ticket and kept on the run (`previewVerdict`); a rejected one fails the run. Showing it on the PR and the ticket is AI-880.                                                                                                                                                                                                              |
| One in, one out | Adds the `preview-check` routed step (reviewing group, fast tier) and one Needs-you cause; nothing goes: no step checked a PR's running app before.                                                                                                                                                                                                                                        |

## Considered options

| Option                                            | Cost                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **OIDC report tied to a known agent PR (chosen)** | A forged report can at most re-check a real agent PR at its real head, within the per-head cap; one code host read |
| Learn of previews from the PR comment or webhook  | No new entry point, but a parser for the preview comment, which the PR's branch can also write                     |
| Start a check on every PR open or push            | No report needed, but it starts before the preview exists and can't know its URL                                   |

## Consequences

- Good: an agent PR gets its acceptance criteria checked against its running preview before merge, with no step from Andy.
- Bad: a new public entry point accepts pull request runs, which anyone with write access can shape. Bounded as above. Risk: [R-AI-879](../../security/risks/R-AI-879.md).
- Nothing runs until the kept executor pieces from runbook `preview-check.md` exist and the repo sets `GCP_PREVIEW_CHECK_SA`, which is set last.
