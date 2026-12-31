# Runbook: apply a project environment (Andy)

For a managed project whose `deployKind` is `cloud-run`: one apply of the template root in the managed repo's `infra/` (AI-109: M6.22; the baseline PR seeds it, see [`deploy-scaffold.md`](../features/deploy-scaffold.md)). It calls `infra/modules/project-env` (AI-201: M6.16) and `infra/modules/project-budget` once per environment: once for `prod-only`, twice for `dev-and-prod`. You apply it locally the first time. After that, `terraform-apply.yml` applies merged changes from GitHub (AI-1370, ADR-0670; see **Applies from GitHub** below). Run every command from a clone of the managed repo. The setup path's step "Deploy environments" gives the guided deploy command (see **Deploy with one command** below); the by-hand commands in the sections after it are the fallback.

## Deploy with one command

Inside a clone of the managed repo:

```bash
npx -y github:albernhagen/andy-intelligence#v1.15.0 deploy
```

It checks gcloud, terraform and gh are signed in, asks you to pick the project IDs (two for `dev-and-prod`) and the billing account from lists gcloud gives, and pre-fills the region (`us-central1`) and alert email (your gcloud account). Then it creates any missing project, links billing, turns on the APIs Terraform needs first, creates the state bucket, writes `infra/terraform.tfvars` (gitignored; `github_repository_id` from `gh api`), plans, and applies only after you type `yes`. Then it sets the repo variables from `repo_variables`, and last it asks to turn on later applies from GitHub (**Applies from GitHub** below). Steps already done are skipped, so after any stop, fix what it names and run it again. It stops on any change or destroy in the plan ([guided deploy: cloud-run steps](../features/guided-deploy-cloud-run.md), [Terraform steps](../features/guided-deploy-terraform.md)).

If the repo has `.andy/deploy-steps.json`, its own steps run too ([a project's own steps](../features/guided-deploy-declared-steps.md)). Read that file before you run deploy: its steps act with your gcloud login. A secret step asks for the value at a hidden prompt (paste it; nothing echoes) and puts it in Secret Manager. A Cloudflare step reads its API token from Secret Manager and writes the zone ID into `infra/terraform.tfvars`; if it pauses, fix what it names (the token's zone access, the domain) and run deploy again.

## By hand (fallback)

Use these when a change or destroy is intended, or the command can't run.

### Before

- Each GCP project (`<app>-prod`, and `<app>-dev` for `dev-and-prod`) exists and is on the billing account. Its budget comes from this root: don't also add it to `infra/billing` `managed_projects` (`billing.md` §8), or it gets two.
- `cp infra/terraform.tfvars.example infra/terraform.tfvars` (gitignored) and fill in the real values: project IDs, `alert_email`, `billing_account_id`, `github_repository_id` (`gh api repos/<owner>/<name> --jq .id`). Never commit it.
- Your login can create service accounts, IAM bindings, a Workload Identity pool and budgets in those projects and on the billing account.
- The state bucket, once, in the prod project: no public access, versioned, keeping the last 10 old versions (state holds the alert email and IDs; R-AI-109):

```bash
gcloud storage buckets create gs://<prod project>-tfstate --project <prod project> --location us-central1 --uniform-bucket-level-access --public-access-prevention
```

```bash
gcloud storage buckets update gs://<prod project>-tfstate --versioning --lifecycle-file=<(echo '{"rule":[{"action":{"type":"Delete"},"condition":{"isLive":false,"numNewerVersions":10}}]}')
```

### Apply

```bash
terraform -chdir=infra init -backend-config="bucket=<prod project>-tfstate"
```

```bash
terraform -chdir=infra plan -out=deploy.tfplan
```

Expected **adds, 0 to change, 0 to destroy**, where N = entries in `runtime_project_roles`:

| Root           | Adds    | Made of                                                                     |
| -------------- | ------- | --------------------------------------------------------------------------- |
| `prod-only`    | 61 + N  | prod with previews (59 + N), Budget API + budget (2)                        |
| `dev-and-prod` | 98 + 2N | dev with previews (38 + N), prod (56 + N), Budget API + budget for each (4) |

An environment with previews: 7 APIs, 2 registry repos, pool + provider, 4 service accounts, 4 runtime role grants, main deployer 5 grants (2 federation, push, run, actAs), preview deployer 4 grants, 2 services, 1 log exclusion, 1 email channel, 6 usage alerts = 38; prod also gets the uptime check and 2 prod alerts (3, AI-209: M6.19) and the alert-ticket channel (7, AI-1348: Pub/Sub API, push account, its token grant, topic, channel, publisher grant, subscription), so 48, and the apply identities (11 with one project: 2 service accounts, 4 read roles, owner, 2 state grants, 2 federation bindings; 16 in `dev-and-prod`, whose identities also cover dev, AI-1370), so 59. Dev in `dev-and-prod` has `prod_alerts_enabled = false`; prod there drops the 10 preview resources and adds 2 reads on the dev repo (Cloud Run service agent, main deployer). A root applied before AI-209 plans exactly those 3 adds for prod. `kill_switch_enabled = true` adds 15 per environment (billing runbook §8). Anything else (a change or destroy) is drift: stop and check.

```bash
terraform -chdir=infra apply deploy.tfplan
```

### After

- Set the managed repo's variables from the root's output `repo_variables`: every variable the baseline's `deploy.yml`, `release.yml` and `preview.yml` read (names, not credentials), with `DEPLOY_SMOKE_CHECKS` from `smoke_checks` (default `/health 200`; one check per line, kept intact by `--body`):

```bash
terraform -chdir=infra output -json repo_variables > repo-vars.json
```

```bash
jq -r 'keys[]' repo-vars.json | while read -r name; do gh variable set "$name" --repo <owner>/<name> --body "$(jq -r --arg n "$name" '.[$n]' repo-vars.json)"; done && rm repo-vars.json
```

Check: `gh variable list --repo <owner>/<name>`. Then mark "Deploy environments" done on the setup path. What each variable is (AI-206: M6.17). Prefix `GCP_` for prod, `GCP_DEV_` for dev; setting the dev ones makes dev the first environment:

| Variable (after the prefix) | From                                  |
| --------------------------- | ------------------------------------- |
| `PROJECT_ID`, `REGION`      | the inputs `project_id`, `region`     |
| `SERVICE`, `SERVICE_URL`    | outputs `service_name`, `service_url` |
| `WIF_PROVIDER`              | output `workload_identity_provider`   |
| `DEPLOYER_SA`               | output `deployer_email`               |
| `IMAGE_REPO`                | output `image_repository`             |

Plus `DEPLOY_SMOKE_CHECKS` (one check per line, `<path> <status>`, e.g. `/health 200`). A repo onboarded before AI-109: M6.22 has no `infra/`: run the baseline first with `--deploy-kind cloud-run --environments <policy>` (`onboard-a-repo.md` §4a), merge, then this runbook from the top. For PR previews (`preview.yml`, AI-207: M6.18; first environment only, with `preview_enabled = true`), also set, with the same prefix:

| Variable (after the prefix) | From                              |
| --------------------------- | --------------------------------- |
| `PREVIEW_SERVICE`           | output `preview_service_name`     |
| `PREVIEW_DEPLOYER_SA`       | output `preview_deployer_email`   |
| `PREVIEW_IMAGE_REPO`        | output `preview_image_repository` |
| `PREVIEW_SERVICE_URL`       | output `preview_service_url`      |
| `PREVIEW_CHECK_SA`          | output `preview_check_email`      |

`PREVIEW_CHECK_SA` is the preview check's identity (`<service>-pr-check`, ADR-0386): it can only invoke the preview, and only the job in `agent-run.yml` on `main` that declares the GitHub environment `preview-check` can use it. `PREVIEW_SERVICE_URL` pins the URL a preview check may open. Create that environment in the repo, deployable from `main` only, and set `PREVIEW_CHECK_SA` last (runbook `preview-check.md`). The module adds it since AI-1144: the plan counts above don't yet include its 3 adds per environment with previews, nor the 1 in-place change to the provider; a root applied before then plans exactly those. Without `PREVIEW_SERVICE` the `Preview` jobs skip; with only some set, the run fails at its first step naming the missing ones. Check: open a PR that changes code; its `Preview` run comments a `pr-<n>` URL; close it and the comment says the preview was removed.

**Preview environment (AI-1300, ADR-0637).** The preview deployer accepts only `pull_request` jobs in the repo's GitHub environment `preview`, whose protection rule is the App's secrets check. A root applied before AI-1300 plans, per environment with previews, 1 in-place change (the provider's new `attribute.preview_deploy`, and `attribute.preview_check` now also matching GitHub's immutable subject format, AI-1316) and 1 replacement (the `preview_deployer_wif` member: 1 to add, 1 to destroy), and nothing else. Order, or previews fail to sign in: (1) the repo's baseline update PR with the new `preview.yml` (both jobs name `environment: preview`) has merged; (2) the `preview` environment exists with the App as its rule (new-project setup does this, AI-1299; check under Settings → Environments → `preview`); (3) apply this root. Check after apply: open a PR that changes code and confirm its `preview` job signs in and comments a `pr-<n>` URL. On a repo created after 15 July 2026 this also proves GitHub's immutable subject format (`repo:<owner>@<owner id>/<repo>@<repo id>:environment:preview`, the owner id being the token's `repository_owner_id`). If sign-in fails with `unauthorized_client`, the format differs: undo. Undo: apply the root at the previous commit.

- Check: the alert email channel shows in Monitoring → Alerting → Notification channels (Google sends no confirmation for email).
- A deleted pool keeps its ID for 30 days: re-creating within that window fails; undelete it (`gcloud iam workload-identity-pools undelete`) or set another `wif_pool_id`.
- The main service is public (Cloud Run IAM off) unless you set `allow_unauthenticated = false`; then deploys' smoke tests get 403.
- Images are deleted after 30 days unless among the newest 10 or tagged `release-*`. The baseline `deploy.yml` (prod-only) and `release.yml` (promote) tag what prod runs `release-<digest hex>` before traffic moves (AI-389: M6.23); tags are never removed, so every image prod ever served is kept (a few hundred MB each). An image prod served before that tag landed is not: tag it once by hand, `gcloud artifacts docker tags add <image_repository>/<service>@<digest> <image_repository>/<service>:release-<digest hex>` (the digest from the Releases page or `gcloud run revisions describe`).
- The main service has `deletion_protection`: set it false and apply before a destroy.

## Applies from GitHub (AI-1370, ADR-0670)

After the first apply, merged changes to `infra/` apply from `.github/workflows/terraform-apply.yml`, the same flow as the control plane (runbook `terraform-apply.md`). Adds and in-place updates of allowlisted types apply by themselves. A destroy, replace, access change or any other type waits for your approval in the run. The identities are `<service>-tf-check` and `<service>-tf-apply` in the prod project. Their variables are in the root's output `terraform_apply_variables`, kept out of `repo_variables` on purpose.

The workflow skips while `GCP_TF_APPLY_SA` or `GCP_TF_STATE_BUCKET` is unset. Turning it on takes the `apply` and `apply-approval` environments (main only, you as reviewer on the second), the `TFVARS_INFRA` secret, the billing account grants for the budgets, and those variables, in that order. The App creates both environments when a platform files PR merges (AI-1483, ADR-0734), so they are normally there already. The guided deploy's last step does the rest after you say yes (AI-1376, [what it checks](../features/guided-deploy-github-apply.md)). Don't set them by hand: setting `GCP_TF_APPLY_SA` before both environments have their rules would let GitHub create `apply-approval` with no reviewer. Said no? Run deploy again; it offers the step whenever something is missing. **Changed `infra/terraform.tfvars` later?** Don't apply it by hand: send it to both environments and run the workflow, `for e in apply apply-approval; do gh secret set TFVARS_INFRA --env $e < infra/terraform.tfvars; done && gh workflow run terraform-apply.yml --ref main`. Otherwise GitHub's next run puts the old values back. Turn it off: `gh variable delete GCP_TF_APPLY_SA`. GitHub offers required reviewers and branch rules on a private repo's environments only on some paid plans; where it doesn't, the step stops before setting any variable, and you keep applying by hand. A root seeded before AI-1370 keeps its own `main.tf` (seeds are never rewritten) and has no lock file. After its module pin moves past AI-1370 it plans only an in-place change per environment's provider (the two new mappings) and nothing else. It gets the identities only once `terraform_apply` and the `terraform_apply_variables` output are added to its root by hand (copy both from `template/infra/cloud-run/`), and `infra/.terraform.lock.hcl` is committed; until then the guided deploy's last step stops and says so.

## Prod alerts

Module `infra/modules/project-alerts` (AI-209: M6.19), called by `project-env` while `prod_alerts_enabled` (default on). Both alerts email `alert_email` and auto-close after 24h. About $0.20/month per prod service (2 alert conditions at $0.10); the uptime check (~26k runs a month) is inside the 1M free per project.

| Alert                          | Fires when                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------ |
| `Prod down: <service> /health` | `/health` (`health_path`) fails from 2 of 3 US regions for 5 minutes           |
| `Prod errors: <service> 5xx`   | More than 5 5xx responses in 5 minutes (`prod_error_threshold_per_5m`, ≤ 1000) |

- Check after apply: Monitoring → Uptime checks shows `<service> /health` passing. The app must answer `/health` with 2xx; the seeded starter (`Dockerfile`, `src/server.ts`, AI-401) does, on `$PORT` (8080), as the non-root `node` user. Try it before the first deploy: `docker build -t app . && docker run --rm -p 8080:8080 app`, then `curl localhost:8080/health`.
- When one fires: open the service's logs; if a release caused it, roll back from the Releases page or MCP (`deploy-and-rollback.md`).
- Both alerts also go to the Andy Intelligence alert-ticket channel (`alert_push_endpoint`, default on; null for email only): 7 more adds in prod, or 7 adds and 2 in-place changes for a root applied before AI-1348. Then set the project's alert identity to output `alert_identity` (runbook [`alert-tickets.md`](alert-tickets.md)).
- With `allow_unauthenticated = false` there is no uptime check (it can't send a token); the 5xx alert stays.
