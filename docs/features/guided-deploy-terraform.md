# Guided deploy: Terraform steps

AI-1336. The Terraform part of the [guided deploy](guided-deploy.md). It guards against the mistakes of the first managed deploy: a mistyped project ID, an example value applied, `terraform.tfvars` overwritten, and a missing value that silently removed live services.

## Product

All four steps run in `infra/`, the Terraform root of a `cloud-run` project ([deploy scaffold](deploy-scaffold.md)). Without `infra/main.tf` each counts as done.

1. **tfvars-values:** sets `prod_project_id` and `region` from the saved choices in `infra/terraform.tfvars`, and `dev_project_id`, `billing_account_id` and `alert_email` when those were chosen ([cloud-run steps](guided-deploy-cloud-run.md)). An existing file keeps every other line as it was (comments, lists, line endings); a new one starts as a copy of `terraform.tfvars.example`. Git is made to ignore it first. The choices file wins: a different value typed into tfvars is set back, so fix those in `.andy/deploy-choices.json`.
2. **tfvars-inputs:** stops before planning while any input the example sets is missing, empty or still the example's value, naming each. Edit the file, press Enter.
3. **projects:** each project ID (the choice and every `*_project_id` in tfvars) must exist, be visible to the signed-in gcloud account and be `ACTIVE`. Otherwise it names the ID and stops; no Terraform runs. Fix the chosen ID in the choices file and any other ID in tfvars.
4. **terraform-apply:** init with `-reconfigure` (state bucket `<prod project>-tfstate`, so a corrected project ID points at its own bucket), plan, then read `terraform show -json`. Any change in place, destroy, replace or forget is drift (a first deploy only adds): it stops the deploy and names each resource and why; a deployed Cloud Run service or domain mapping is called out. Otherwise it shows the plan, then the region and alert email (Terraform hides the email), and applies that saved plan only when Andy types `yes`. The apply prints as it runs. When a Terraform command fails, it shows each error's message, resource and explanation, and says to wait and run again when Google was still turning an API on. Done when a plan has no changes.

An intended change, destroy or replace is applied by hand ([runbook](../runbooks/project-env.md)); then run deploy again, and its clean plan lets the later steps, such as the repo variables, run. When gcloud can't list projects or billing accounts, deploy prints the error and asks Andy to type the value.

**How it works:** each step checks before and after it acts, so a rerun resumes. The saved plan `infra/deploy.tfplan` holds sensitive values in plain text, so it is deleted after every run.

**How to use:** run `deploy` in the managed repo ([guided deploy](guided-deploy.md)); after a stop, fix what it names and run it again.

## Architecture

- **Code:** `platform/baseline/deploy-terraform.mjs` (`TERRAFORM_STEPS`; pure `setTfvars`, `inputProblems`, `projectIds`, `riskyChanges`), listed in `DEPLOY_STEPS` in `deploy.mjs`. Tests: `deploy-terraform.test.mjs`, with plan JSON fixtures (a destroy, a replace, a count-0 drop) and a tfvars merge.
- **Security:** risk [R-AI-1336](../security/risks/R-AI-1336.md).
