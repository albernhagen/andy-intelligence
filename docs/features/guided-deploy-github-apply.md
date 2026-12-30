# Guided deploy: Terraform applies from GitHub

AI-1376. The last step of the [guided deploy](guided-deploy.md). It turns on `terraform-apply.yml` ([ADR-0670](../architecture/adr/0670-managed-projects-apply-terraform-from-github.md)) in a `cloud-run` project, so merged `infra/` changes apply from GitHub and Andy never applies that project by hand again.

## Product

- **Asks first:** it lists every environment, secret, billing role and variable it will set, then waits for yes. On no it changes nothing; every other step is already done, and a later run offers it again.
- **Sets, in this order:** environments `apply` (main only) and `apply-approval` (main only, waits for Andy); secret `TFVARS_INFRA` in both, from `infra/terraform.tfvars`; Billing Account Viewer for `<service>-tf-check`, and Viewer and Costs Manager for `<service>-tf-apply`; then, once both environments read back right, `GCP_TF_CHECK_SA`, `GCP_TF_STATE_BUCKET` and `GCP_TF_APPLY_SA`, which switch the workflow on.
- **Stops, changing nothing,** when the root has no apply identities (seeded before AI-1370), or when `main` on GitHub lacks the workflow or `infra/.terraform.lock.hcl`, or holds a different `infra/`: the first run from `main` would undo what was just applied.
- **Done when** all of it is in place and GitHub's copy of `terraform.tfvars` isn't older than the local file. Edit the file and run `deploy` again to refresh it.
- **Never shown:** the file's text goes only to `gh secret set` on stdin.

**How to use:** run `deploy` and answer yes at the last step. Turn it off with `gh variable delete GCP_TF_APPLY_SA`.

## Architecture

- **Code:** `platform/baseline/deploy-github-apply.mjs` (`GITHUB_APPLY_STEP`). The environments, billing roles and variables come from `apply-environments.mjs`, shared with the control plane's `pnpm apply-env`. Tests: `deploy-github-apply.test.mjs`, with a fake GitHub that keeps state.
- **Security:** [R-AI-1370](../security/risks/R-AI-1370.md), area [`infrastructure.md`](../security/infrastructure.md).
