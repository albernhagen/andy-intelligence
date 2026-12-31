---
title: When a new repo's baseline PR merges, the App applies the baseline settings and creates the agent environment
status: proposed (accepted when merged), amended by 0734 (four Terraform environments)
date: 2026-12-06
amends: 0173 (a second trigger, and the `agent` environment added to the write allowlist)
---

# 0216 — The App sets up a new repo on its baseline PR's merge

AI-564: The App applies repo settings and creates the agent environment when a project is created (epic AI-532, design AI-552 option B).

## Context and Problem Statement

After AI-563 the registration PR holds every baseline file, but a new repo still needed Andy's terminal: `apply` for the rulesets and Actions settings (the release rollout of ADR-0173 runs only when a CLI tag is cut) and `token` for the `agent` environment (main only). One-click Add project needs neither.

GitHub's docs: creating an environment and adding a deployment branch rule need **Administration: write**, which the App already holds for ADR-0173; listing branch rules needs Actions read (the App has write). No new permission.

## Decision Outcome

| Topic       | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger     | The signed webhook of a PR merged into a managed repo's default branch from the App's `baseline/<sha7>` branch (not a fork); an update PR (`baseline/update-<sha7>`) only while the repo has no `agent` environment or the project's setup ticket is open, and then only the environment (the update merge applies its own settings, AI-577), except on a retry with the setup ticket open, which redoes the settings too so the ticket closes only when all is set. The two reads that decide this share the 25 s time box. Never the baseline source. Redeliveries re-run it. |
| Settings    | The release rollout's writer (`SettingsRollout.applyTo`) on that one repo, with `platform/baseline/github/*.json` at the source's `main`, never at the commit a branch name points to (it could be an older, weaker one). Only drifted sections are written.                                                                                                                                                                                                                                                                                                                    |
| Environment | `agent`: PUT with `deployment_branch_policy` custom rules only (protections already on it kept), then the branch rule `main` if missing. 404/422 (no environments on the plan) is not an error: agent runs read the repo secret. The token sync (ADR-0212) writes its secret.                                                                                                                                                                                                                                                                                                   |
| Allowlist   | `assertSettingWrite` adds `PUT environments/agent` (body: only the branch policy `{protected_branches: false, custom_branch_policies: true}` and kept protections) and `POST environments/agent/deployment-branch-policies` (body: exactly `main`, type `branch`). No delete, no other environment, no secrets path.                                                                                                                                                                                                                                                            |
| Time box    | 25 s per merge (as ADR-0173); writes stop at the deadline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Refusal     | One Needs-you ticket per repo, "New repo setup not finished: <repo>": what failed and, for a 401/403, **Administration: Read and write** with the runbook link and the installation page. A later baseline PR merge retries and closes it once everything is set.                                                                                                                                                                                                                                                                                                               |
| Setup steps | Repo settings, reusable workflows and agent environment show no command; they read done from the repo and link the grant runbook while the App may not read them. The `token` command stays only where the token sync isn't configured.                                                                                                                                                                                                                                                                                                                                         |

### Consequences

- Good: a new project needs no `apply` or `token`; Andy only merges the baseline PR.
- Bad: the App's Administration grant now also creates an environment and its branch rule on managed repos. The allowlist keeps it to `agent`, custom rules only, so code can't open it to every branch (R-AI-564).
- The webhook delivery can outlast GitHub's 10 s timeout; the work still finishes.
