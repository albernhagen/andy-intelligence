# Guided deploy: cloud-run steps

AI-1337. The cloud-run part of the [guided deploy](guided-deploy.md): it takes a `cloud-run` repo ([deploy scaffold](deploy-scaffold.md)) from no Google Cloud project to applied environments and set repo variables. Andy only picks the project IDs and billing account, accepts or edits the alert email, and approves the plan.

## Product

- **Choices** (asked once, saved in the gitignored choices file): the prod project ID, the dev one too for `dev-and-prod` (both numbered from `gcloud projects list`; type a new ID to create it), the billing account (from `gcloud billing accounts list`), the region (`us-central1`) and the alert email (default: the signed-in gcloud account).
- **Steps, before Terraform:** create each project that is missing; link billing where it is off; turn on every API the deploy uses, before Terraform does (a new API takes a while to work everywhere, AI-1482); create `gs://<prod project>-tfstate` with uniform access, public access prevention, versioning and a rule keeping the last 10 old versions (an existing bucket missing any of these is updated); fill `github_repository` and `github_repository_id` (from `gh api repos/{owner}/{repo}`) and `service_name` (from the repo name) into `infra/terraform.tfvars` when missing or still the example's.
- **Then** the [Terraform steps](guided-deploy-terraform.md) also write the billing account, alert email and dev project ID, and show the region and alert email before Andy approves.
- **After apply:** sets each repo variable from the `repo_variables` output that is missing or differs, one `gh variable set` per variable, so a multi-line `DEPLOY_SMOKE_CHECKS` keeps its lines.

**How it works:** each step checks first and skips what is done, so a rerun resumes; a failing `gcloud`, `gh` or `terraform` command stops the deploy at its step with the command's error.

**How to use:** inside the managed repo, run `deploy` ([guided deploy](guided-deploy.md)).

## Architecture

- **Code:** `platform/baseline/deploy-cloud-run.mjs` (`CLOUD_RUN_SETUP_STEPS`, `CLOUD_RUN_FINISH_STEPS`, `CLOUD_RUN_CHOICES`; pure `bucketProblems`, `variablesToSet`, `serviceNameFor`), listed in `DEPLOY_STEPS` and `CHOICES` in `deploy.mjs`. Tests: `deploy-cloud-run.test.mjs`, with a fake gcloud and gh.
- **Security:** risk [R-AI-1337](../security/risks/R-AI-1337.md).
