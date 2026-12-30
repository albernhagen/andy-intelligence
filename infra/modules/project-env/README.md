# Module `project-env`

The **`cloud-run` deploy kind's** Terraform module (ADR-0114: Dev → prod releases). Only projects whose `deployKind` is `cloud-run` use it; a project with `deployKind: none` has no deploy Terraform, and any later kind brings its own module. One call = one environment (`<app>-dev` or `<app>-prod`) in an **existing** GCP project; nothing here creates projects or budgets (`project-budget` does budgets).

Called by a template root in the managed repo (AI-109: M6.22); Andy plans and applies by hand ([runbook](../../../docs/runbooks/project-env.md)). [`examples/basic`](examples/basic) shows a call with fake IDs.

## What it creates

| Resource                                           | Detail                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cloud Run service `<service>`                      | Caps (ADR-0028): scale to zero, `max_instances` (2, at most 10), `concurrency` (80), `request_timeout_seconds` (60). Public by default (`allow_unauthenticated`): the app does its own auth, and the safe-deploy smoke tests and verify task call it without a token                                                                                                                 |
| Cloud Run service `<service>-preview`              | `preview_enabled` (first environment only): PR revisions tagged `pr-<n>`, `preview_max_instances` (1, at most 3); Cloud Run IAM on unless `preview_allow_unauthenticated`, so the preview workflow (AI-207: M6.18) must send an identity token or turn that on                                                                                                                       |
| Artifact Registry `<service>`, `<service>-preview` | Keep the newest 10 and any tag starting `release-` (`image_keep_tag_prefixes`), delete the rest after 30 days. The baseline `deploy.yml` (prod-only) and `release.yml` (promote) tag what prod runs `release-<digest hex>` (AI-389: M6.23), so a cold start or rollback can still pull it.                                                                                           |
| Workload Identity pool + provider                  | Accepts tokens only from `github_repository` with `github_repository_id`                                                                                                                                                                                                                                                                                                             |
| `<service>-deploy` (main deployer)                 | Federates only from `deploy.yml` and `release.yml` on `refs/heads/main` (`main_deployer_workflows`). Push to `<service>`, `run.developer` on `<service>`, actAs `<service>-run`                                                                                                                                                                                                      |
| `<service>-pr-deploy` (preview deployer)           | Federates only from `pull_request` jobs in the repo's `preview` environment, behind the secrets check (ADR-0637; forks get no token). Push to `<service>-preview`, `run.developer` on that service, actAs `<service>-pr-run`                                                                                                                                                         |
| `<service>-run`, `<service>-pr-run`                | Runtime identities: logs and traces in this project; `runtime_project_roles` for the main one only. No access to another environment                                                                                                                                                                                                                                                 |
| Promote read (optional)                            | `promote_source_repository` on prod in `dev-and-prod`: this project's Cloud Run service agent reads the dev repo, so promote ships the same digest; the main deployer gets writer there, to check the digest exists (AI-390) and tag it `release-*` (AI-389)                                                                                                                         |
| Apply identities (`terraform_apply`, optional)     | On the environment whose project holds the state (prod): `<service>-tf-check` (plan read roles on this project and `other_project_ids`, state read) and `<service>-tf-apply` (owner of them, state write), federating only from `terraform-apply.yml` on `refs/heads/main` in environment `apply` / `apply-approval` (AI-1370, ADR-0670). Outputs `tf_check_email`, `tf_apply_email` |
| Log exclusion, usage alerts                        | Successful `/health` and `/assets/` request logs dropped; the six M1.15 usage alerts to `alert_email`                                                                                                                                                                                                                                                                                |
| Prod alerts (`prod_alerts_enabled`, default on)    | Module [`project-alerts`](../project-alerts): uptime check on `health_path` and a 5xx alert to `alert_email` (AI-209: M6.19). No uptime check when `allow_unauthenticated` is off. Turn off for dev                                                                                                                                                                                  |
| Alert tickets (`alert_push_endpoint`)              | Module [`project-alert-channel`](../project-alert-channel), prod only: prod alerts also go to a Pub/Sub channel that pushes to Andy Intelligence, which opens a bug ticket (AI-1348). Output `alert_identity` is the project's alert identity. `null`: email only                                                                                                                    |

Threat model: [`docs/security/infrastructure.md`](../../../docs/security/infrastructure.md), risks R-AI-201 to R-AI-201-4 and R-AI-1370.

## Wiring a workflow

`google-github-actions/auth` with `workload_identity_provider` = output `workload_identity_provider` and `service_account` = `deployer_email` (deploy.yml, release.yml) or `preview_deployer_email` (the preview workflow). The job needs `permissions: id-token: write`. A workflow file renamed from `deploy.yml` or `release.yml` stops federating until `main_deployer_workflows` lists it.

## Tests

Plan-only, mocked provider, no credentials; `platform/actions/terraform-check` runs both in CI:

```bash
terraform -chdir=infra/modules/project-env init -backend=false && terraform -chdir=infra/modules/project-env test
```

```bash
terraform -chdir=infra/modules/project-env/examples/basic init -backend=false && terraform -chdir=infra/modules/project-env/examples/basic test
```
