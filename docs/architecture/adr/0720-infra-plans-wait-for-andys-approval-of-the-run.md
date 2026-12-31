---
title: Builds may change Terraform on a PR only Andy merges, and an infra PR is planned only after he approves its run
status: proposed (AI-1451; accepted when Andy merges its PR)
date: 2026-12-31
amends: 0622 (which PRs get the plan environment)
---

# 0720 — An `infra/` PR gets the Terraform plan's credentials only after Andy approves its run

This records the whole decision of AI-1438 (let builds change Terraform, on a PR only Andy merges). AI-1451 is the first of its three pieces.

`terraform plan` runs code from the PR: providers, modules and `external` data sources. In CI it signs in as the plan identity, which can read the state bucket, and the state holds secret values. ADR-0622 put that identity behind the secrets check (the control plane's answer on whether a CI job may read an environment's credentials), but the check opens `plan` to any PR that changes no workflow or review file. A PR that changes only `infra/` passes. That was bearable while no build could write `infra/`.

## Decision

1. **Builds may edit `infra/` once the last piece merges** ("Lift the infra/ edit block for builds"). Until then the executor keeps refusing those edits. That piece must not merge before this one is deployed and `pnpm plan-env` has run.
2. **Only Andy merges such a PR.** `infra/**` stays a kept path (files only Andy's merge can change) in every merge mode. Both agent reviews still run on it.
3. **A PR's plan waits for Andy.** `terraform-plan.yml` starts with a job in a new environment, `plan-approval`. Andy is its only required reviewer, and it has no secrets and no cloud sign-in. He clicks Review deployments on the GitHub run.
4. **The secrets check verifies the approval itself.** For `plan`, when the PR's changed files (old names of renames included) touch `infra/`, it reads the run's approvals from GitHub. It approves only if a person whose login is the repository's owner approved `plan-approval` on that run. A run belongs to one commit, and the check already refuses a run that isn't the PR's head, so a new commit needs a new approval. An unreadable answer, an app or bot, another environment or a rejection is refused.
5. **The rule belongs to `plan` only.** `infra/` does not join `SECRETS_CHECK_PATHS`, because that list also takes the agent reviews away from a PR. A PR that changes a workflow too is still refused, approved or not.
6. **Waiting or refused, the plan holds nothing up.** `plan` and `plan-approval` are not required checks, so they start no fix task. The merge check that reads every check on a PR no ticket names leaves both out when the PR changes `infra/`.
7. **Runs from `main` are unchanged:** by hand or for the weekly security review, they skip the approval.

## Options considered

- **No plan before merge.** The least code. Rejected: Andy would merge without seeing the plan, and after the merge, adds and in-place updates apply without asking him (ADR-0658).
- **A button on the merge card.** Rejected: the most code and a new control in the app, for what GitHub already does.
- **GitHub PR reviews.** Rejected: Andy is the author of session PRs and the only code owner, and GitHub lets nobody approve their own PR.
- **Trust the workflow's job order alone.** Rejected: GitHub creates a missing environment with no reviewers, and the job would then pass by itself. The secrets check refuses that run.

## Consequences

- One click for each commit Andy wants planned, and one setup step (`pnpm plan-env`). Until that step, infra PRs get no plan.
- He should read the Terraform diff before approving: the approval lets that commit's code run as the plan identity.
- A plan that ran and failed no longer holds an infra PR that no ticket names. It never held a ticket's PR. The apply plans again before it changes anything.
- Whoever acts as Andy on GitHub can approve, an agent session using his `gh` sign-in included (R-AI-1280).
- **Undo.** To stop builds from editing `infra/`, revert the last piece. To drop the approval, first make sure that piece is reverted, then revert AI-1451's PR and delete the `plan-approval` environment. No cloud change is needed either way.
