---
title: The preview check opens a PR preview as its own invoke-only identity
status: proposed
date: 2026-12-21
amends: 0114 (dev-to-prod releases: PR previews)
---

# 0386 — The preview check opens a PR preview as its own invoke-only identity

AI-876. A managed project's `<service>-preview` Cloud Run service runs with Cloud Run IAM on (`preview_allow_unauthenticated = false`, the default), so only a caller with `roles/run.invoker` on it can load a `pr-<n>` URL. A check that opens the preview from the agent-run workflow (`agent-run.yml`, the managed repo's caller of the platform executor) has no such identity today: the preview deployer (`<service>-pr-deploy`) has invoker through `run.developer`, but it also pushes images and deploys, and it federates from every same-repo `pull_request` run.

## Decision Outcome

Add one service account per environment with previews, in `infra/modules/project-env`:

| What          | Decision                                                                                                                                                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identity      | `<service>-pr-check`, created only with `preview_enabled` (like `<service>-pr-deploy`).                                                                                                                                                                                                                            |
| Grant         | `roles/run.invoker` on the `<service>-preview` service only. No project role, no registry role, no actAs, nothing on `<service>`, nothing in another project.                                                                                                                                                      |
| Federation    | A new provider attribute `attribute.preview_check`, `yes` only when `assertion.workflow_ref` is `<repo>/.github/workflows/agent-run.yml@refs/heads/main` and `assertion.sub` is `repo:<repo>:environment:preview-check` (the job declares the GitHub environment `preview-check`). The binding accepts only `yes`. |
| Repo          | The provider's existing condition already refuses every repo but this one (name and numeric ID).                                                                                                                                                                                                                   |
| Repo variable | Output `preview_check_email`; the template roots publish it as `GCP_PREVIEW_CHECK_SA` (`GCP_DEV_PREVIEW_CHECK_SA` for dev first).                                                                                                                                                                                  |

The Terraform, for `identities.tf` (plus the mapping line in the provider's `attribute_mapping` and the output in `outputs.tf`):

```hcl
# In google_iam_workload_identity_pool_provider.github attribute_mapping:
"attribute.preview_check" = "assertion.workflow_ref == '${var.github_repository}/.github/workflows/agent-run.yml@refs/heads/main' && assertion.sub == 'repo:${var.github_repository}:environment:preview-check' ? 'yes' : 'no'"

resource "google_service_account" "preview_check" {
  count        = local.preview
  project      = var.project_id
  account_id   = "${var.service_name}-pr-check"
  display_name = "Preview check: invokes ${local.preview_name}"
  description  = "agent-run.yml preview-check job on main of ${var.github_repository}; invoke ${local.preview_name} only (AI-876)"
}

resource "google_service_account_iam_member" "preview_check_wif" {
  count              = local.preview
  service_account_id = google_service_account.preview_check[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.wif_principal_set}/attribute.preview_check/yes"
}

resource "google_cloud_run_v2_service_iam_member" "preview_check_invoker" {
  count    = local.preview
  project  = var.project_id
  name     = google_cloud_run_v2_service.preview[0].name
  location = google_cloud_run_v2_service.preview[0].location
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.preview_check[0].email}"
}

output "preview_check_email" {
  description = "Preview check (agent-run.yml preview-check job on main): invokes the preview only; null without previews."
  value       = var.preview_enabled ? google_service_account.preview_check[0].email : null
}
```

Plan: 3 adds per environment with previews (account, federation binding, invoker binding) and 1 in-place change to the provider (the mapping).

### Options rejected

- **Reuse `<service>-pr-deploy`.** It can push images and deploy the preview, and any same-repo `pull_request` run can use it. A check needs to read, not deploy.
- **Turn Cloud Run IAM off on the preview (`preview_allow_unauthenticated = true`).** Unmerged PR code, possibly in the prod project, would be open to the internet.
- **Bind on `workflow_ref` alone.** Every job in `agent-run.yml`, including the agent job that runs model-written commands, would get the token. The `preview-check` environment narrows it to the one job that declares it.
- **Bind on `sub` alone (`environment:preview-check`).** Any workflow file in the repo could declare that environment; pinning `workflow_ref` keeps it to `agent-run.yml` on `main`.
- **A project-level `run.invoker`.** It would also reach `<service>`, the main service.

### Consequences

- Good: the check can load a private preview with a short-lived token and nothing else; no key exists.
- Bad: the managed repo needs a GitHub environment `preview-check`, limited to `main`, and one more repo variable.
- Risk: [R-AI-876](../../security/risks/R-AI-876.md).
