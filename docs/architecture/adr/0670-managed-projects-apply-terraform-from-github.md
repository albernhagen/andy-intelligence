---
title: Managed projects apply Terraform from GitHub after merge
status: proposed (AI-1370; accepted when Andy merges its PR), amended by 0734 (the App creates `apply` and `apply-approval`)
date: 2026-12-30
amends: 0011 (Andy applies every root), for managed `cloud-run` projects
---

# 0670 — Managed projects apply Terraform from GitHub after merge

AI-1370. Andy, Dec 29: the control plane's post-merge apply (ADR-0658, ADR-0665) "should also apply to managed projects too". Until now a managed `cloud-run` project's `infra/` root was applied only by Andy, from his laptop (runbook `project-env.md`).

## Decision

- **Same flow, same code.** `cloud-run` projects get `.github/workflows/terraform-apply.yml` as a platform file (`template/.github/workflows/terraform-apply.yml`). Its jobs match the control plane's, and a test checks that. It calls `platform/actions/terraform-apply` pinned to the platform files commit, for the one root `infra/`, with tfvars from the environment secret `TFVARS_INFRA` and the state bucket from the repo variable `GCP_TF_STATE_BUCKET`. Adds and in-place updates of allowlisted types apply by themselves. Everything else waits for Andy in `apply-approval`. Projects with deploy kind `none`, MEDI included, don't get it.
- **Identities live in `project-env`.** The environment whose project holds the state (prod) sets `terraform_apply`. That creates `<service>-tf-check` (the plan read roles on every project the root manages, and read access to state) and `<service>-tf-apply` (owner of those projects, and write access to state). Only `terraform-apply.yml` on `refs/heads/main`, in environment `apply` (the check job and the automatic apply) or `apply-approval` (the apply that waits for Andy), can use them. `apply` has no reviewer, so the identity alone doesn't hold a plan for Andy. The action's sorting does: `auto` gets only plans that apply by themselves, and the job re-checks that before applying (ADR-0658). The whole subject is compared, in both of GitHub's formats (`attribute.apply_check`, `attribute.applies`).
- **Pinned platform modules count as reviewed.** A module source that is `git::https://github.com/albernhagen/andy-intelligence.git//infra/modules/<name>?ref=<40-hex sha>`, as the platform files write it, doesn't send a plan to approval. A tag, a branch name or any other source still does. Any commit of this repo matches, not only one on `main`. The module's resources and data sources are still checked, and `infra/**` is a kept path in the managed repo.
- **The root's lock file is seeded.** `infra/.terraform.lock.hcl`, Google provider only, comes with the template root, because the apply refuses a root without one (ADR-0665).
- **The first apply stays local.** It creates the pool and these identities. The guided deploy then sets up the environments, secrets, variables and billing account grants (AI-1376). Until then the workflow skips.

## Consequences

- Andy stops applying managed-project Terraform by hand after the first deploy. He approves risky plans in GitHub instead.
- `infra/**` and `.github/**` are kept paths in every project (merge-paths.ts), so Andy merges every change the apply identity would run.
- Each managed project gains an owner-level identity reachable from GitHub (R-AI-1370).
