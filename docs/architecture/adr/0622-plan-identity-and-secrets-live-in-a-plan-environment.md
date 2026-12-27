---
title: The Terraform plan identity and its secrets live in a plan environment behind the secrets check
status: proposed (AI-1280; accepted when Andy merges its PR)
date: 2026-12-27
amends: 0596 (a third environment the secrets check approves), 0011 (CI plan credentials)
---

# 0622 — The plan identity and its secrets live in a `plan` environment

AI-1280, before build agents may edit workflows (AI-1281, ADR-0612). Today any job of this repo, on any branch, can sign in as the read-only Terraform plan identity (`tf_plan`: project viewer and the state bucket), because its Workload Identity binding accepts every token minted for the repo. Any job can also read the plan's variable secrets (`TF_VAR_*`, Andy's addresses). So a PR that edits a workflow could reach both before Andy reviews it.

## Decision

- **`terraform-plan.yml`'s job names the `plan` environment.** The `TF_VAR_*` secrets move into it. `pnpm plan-env` does Andy's part (`docs/runbooks/plan-environment.md`): it creates the environment, copies the secrets from his local `terraform.tfvars`, enables the App rule, deletes the repo copies once main's workflow names `plan`, then applies `infra/bootstrap`. Managed repos have no CI plan identity, so the platform has nothing to do for them.
- **The plan identity accepts only the `plan` environment's jobs.** The bootstrap pool maps `attribute.plan_env` to `yes` when the token's `sub` is `repo:<this repo>:environment:plan`, and `tf_plan`'s binding names `attribute.plan_env/yes`. This uses the same pattern as project-env's `preview_check` (ADR-0386).
- **`plan` joins `GATED_ENVIRONMENTS`,** and Andy lists the App's secrets check as its protection rule. The check opens it to `main` and to same-repo PRs that change no protected path. Before, every same-repo PR got these credentials, so the rule only takes them from a PR that changes a workflow.
- **`ANTHROPIC_API_KEY` lives only in the `agent` environment,** never as a repo secret (the runbook checks for one and removes it).
- **The preview deployer stays bound to `pull_request` runs** (project-env, AI-201). It can push and deploy only the preview service, which a PR's own code already reaches through `preview.yml`, so an edited workflow gains nothing beyond what any PR gets. Recorded as residual in R-AI-1280.

## Consequences

- A PR that changes both `infra/control-plane/` and a protected path gets no CI plan: the job's environment is refused. Andy plans those locally, as for every apply (ADR-0011).
- Order: merge, deploy, create `plan` with its secrets and the App rule, check a plan run, then apply `infra/bootstrap`. Applying first breaks CI plans until the workflow names the environment.
- Undo: apply `infra/bootstrap` at the previous commit, then move the secrets back.
