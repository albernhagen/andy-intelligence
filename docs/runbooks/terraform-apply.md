# Runbook: Terraform applies from GitHub

AI-1360 (ADR-0658). After a merge to `main` that changes `infra/control-plane`, `infra/billing` or `infra/modules`, [Terraform apply](https://github.com/albernhagen/andy-intelligence/actions/workflows/terraform-apply.yml) plans each root against what is live and applies it. `infra/bootstrap` and `infra/dns` you still apply from your Mac.

## Once: turn it on (about 10 minutes)

After the AI-1360 PR merges, **run `pnpm apply-env` on your Mac** (signed in to `gh`, `gcloud` as the billing account's administrator, `terraform` on PATH, both roots' `terraform.tfvars` filled in). It says what it will do and asks first. It sets up the environments `apply` and `apply-approval` (main only; the second waits for you), copies each `terraform.tfvars` into them as `TFVARS_CONTROL_PLANE` and `TFVARS_BILLING`, runs `terraform apply` in `infra/bootstrap` (expect 12 to add: `tf-check`, `tf-apply` and their grants; 1 to change: the pool provider's mapping; 0 to destroy), grants both on the billing account, then sets `GCP_TF_CHECK_SA` and `GCP_TF_APPLY_SA`, which turn the workflow on. Last, it offers to run the workflow for what `main` holds now. Safe to run again.

Check: the run's `terraform-check` job shows a plan for both roots, and nothing it shouldn't.

## Each infra merge

1. Merge the PR. Its **Terraform plan** check shows what would change in `infra/control-plane` (`infra/billing` isn't planned on PRs, ADR-0029).
2. **Adds and in-place updates of known-safe types apply by themselves** in `terraform-apply` (the allowlist `SAFE_TYPES` in `platform/actions/terraform-apply`, ADR-0665). You need do nothing.
3. **Anything else** (a destroy, replace, forget or import; an access change such as an IAM grant, service account, sign-in settings, Firestore rules or the identity a resource runs as; a type outside the allowlist; a provisioner or an unknown data source; or a push that changed the apply workflow or action) waits in `terraform-apply-approval`. GitHub emails you. Open the run, read the `terraform-check` summary (counts and addresses; the values are in the PR), then **Review deployments → Approve and deploy**, or **Reject**. An open approval holds back later applies, so reject one you don't want.

Each apply plans again and stops if the plan changed since the check: run the workflow again to see the new one. A changed runtime settings secret starts a deploy by itself (dispatched as `github-actions[bot]`, which `deploy.yml` lets through on a dispatch only, AI-1392).

## Change a private setting

`terraform.tfvars` values (allowed emails, alert address, billing account ID) live in the `TFVARS_*` secrets. Edit your local file, run `pnpm apply-env` again (it refreshes both environments), and let it run the workflow.

## When it fails

The run prints Terraform's error headlines without quoted values. A root that fails to plan fails `terraform-check` but the other root still applies. `tf-check` and `tf-apply` have no rights in managed projects' own GCP projects, so a `managed_projects` entry with `kill_switch_enabled` fails `infra/billing`'s plan: apply that root locally (and say so in the PR). A deploy running for 40 minutes stops the apply before it starts; run it again later. A run waiting for your approval holds back later applies (one at a time); reject it if you don't want it.

**Turn it off:** delete the repo variable `GCP_TF_APPLY_SA`; the workflow then skips. **Undo fully:** also apply `infra/bootstrap` at the commit before AI-1360.
