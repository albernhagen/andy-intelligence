# Identities (threat model: docs/security/infrastructure.md, R-AI-201 to R-AI-201-4). No keys:
# GitHub Actions federates with this project's own pool; each role below is bound on one
# resource, never the project, except the runtime identities' log and trace writes.
#
# | Identity           | Federates from                                           | Can                                         |
# | ------------------ | -------------------------------------------------------- | ------------------------------------------- |
# | <svc>-deploy       | main_deployer_workflows on refs/heads/main               | push to repo <svc>, deploy service <svc>    |
# |                    |                                                          | (promote set) write the dev repo            |
# | <svc>-pr-deploy    | pull_request runs in environment preview (ADR-0637)      | push to <svc>-preview, deploy that service  |
# | <svc>-run          | (Cloud Run service <svc>)                                | logs, traces, runtime_project_roles         |
# | <svc>-pr-run       | (Cloud Run service <svc>-preview)                        | logs, traces; nothing else                  |
# | <svc>-pr-check     | agent-run.yml on main, environment preview-check         | invoke <svc>-preview; nothing else          |
# | <svc>-tf-check     | terraform-apply.yml on main, environment apply (AI-1370) | read the projects and state (plan)          |
# | <svc>-tf-apply     | terraform-apply.yml on main, apply or apply-approval     | owner of the projects, write state          |

# ── Workload Identity Federation ────────────────────────────────────────────

resource "google_iam_workload_identity_pool" "github" {
  project                   = var.project_id
  workload_identity_pool_id = var.wif_pool_id
  display_name              = "GitHub Actions"
  description               = "Deploys from ${var.github_repository} only (AI-201)"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-actions"
  display_name                       = "GitHub Actions OIDC"

  attribute_mapping = {
    "google.subject"          = "assertion.sub"
    "attribute.repository"    = "assertion.repository"
    "attribute.repository_id" = "assertion.repository_id"
    "attribute.event_name"    = "assertion.event_name"
    "attribute.ref"           = "assertion.ref"
    "attribute.workflow_ref"  = "assertion.workflow_ref"
    # ADR-0386: "yes" only for the one job that declares environment preview-check in
    # agent-run.yml on main; the preview check's binding accepts nothing else. The whole subject
    # in either GitHub format (AI-1316: repos made after 15 July 2026 get the immutable one).
    "attribute.preview_check" = "assertion.workflow_ref == '${var.github_repository}/.github/workflows/agent-run.yml@refs/heads/main' && (assertion.sub == 'repo:${var.github_repository}:environment:preview-check' || assertion.sub == 'repo:${local.repo_owner}@' + assertion.repository_owner_id + '/${local.repo_name}@${var.github_repository_id}:environment:preview-check') ? 'yes' : 'no'"
    # ADR-0637: "yes" only for a pull_request job that names environment preview, which the
    # control plane's secrets check opens only to PRs that change no protected path. The whole
    # subject is compared, in both of GitHub's formats (`repo:<owner>/<repo>:…` and the immutable
    # `repo:<owner>@<owner id>/<repo>@<repo id>:…`, AI-1314), never a suffix: an environment
    # named `x:environment:preview` (unguarded, created by the PR) must not match.
    "attribute.preview_deploy" = "assertion.event_name == 'pull_request' && (assertion.sub == 'repo:${var.github_repository}:environment:preview' || assertion.sub == 'repo:${local.repo_owner}@' + assertion.repository_owner_id + '/${local.repo_name}@${var.github_repository_id}:environment:preview') ? 'yes' : 'no'"
    # AI-1370 (ADR-0658): "yes" only for terraform-apply.yml on main in environment apply (the
    # check job) or apply or apply-approval (the apply jobs), the whole subject in both formats.
    # Set in every environment; only the one with var.terraform_apply binds identities to them.
    "attribute.apply_check" = "assertion.workflow_ref == '${var.github_repository}/.github/workflows/terraform-apply.yml@refs/heads/main' && (assertion.sub == 'repo:${var.github_repository}:environment:apply' || assertion.sub == 'repo:${local.repo_owner}@' + assertion.repository_owner_id + '/${local.repo_name}@${var.github_repository_id}:environment:apply') ? 'yes' : 'no'"
    "attribute.applies"     = "assertion.workflow_ref == '${var.github_repository}/.github/workflows/terraform-apply.yml@refs/heads/main' && (assertion.sub == 'repo:${var.github_repository}:environment:apply' || assertion.sub == 'repo:${local.repo_owner}@' + assertion.repository_owner_id + '/${local.repo_name}@${var.github_repository_id}:environment:apply' || assertion.sub == 'repo:${var.github_repository}:environment:apply-approval' || assertion.sub == 'repo:${local.repo_owner}@' + assertion.repository_owner_id + '/${local.repo_name}@${var.github_repository_id}:environment:apply-approval') ? 'yes' : 'no'"
  }

  # Only tokens minted for this one repo can federate at all; the ID pins it against a deleted
  # and re-created repo of the same name. Every binding below narrows further.
  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.repository_id == '${var.github_repository_id}'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

locals {
  repo_owner        = split("/", var.github_repository)[0]
  repo_name         = split("/", var.github_repository)[1]
  wif_principal_set = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}"
}

# ── Main deployer ───────────────────────────────────────────────────────────

resource "google_service_account" "deployer" {
  project      = var.project_id
  account_id   = "${var.service_name}-deploy"
  display_name = "Deployer: ${var.service_name} from main"
  description  = "deploy.yml and release.yml on refs/heads/main of ${var.github_repository} (AI-201)"

  depends_on = [google_project_service.apis]
}

# workflow_ref is "<owner>/<repo>/.github/workflows/<file>@<ref>": the top-level workflow and the
# ref it runs on. One binding per allowed file, so only those files, only on main, can deploy:
# a PR (ref refs/pull/N/merge), another branch, or any other workflow on main can't. A reusable
# workflow they call keeps the caller's workflow_ref.
resource "google_service_account_iam_member" "deployer_wif" {
  for_each           = toset(var.main_deployer_workflows)
  service_account_id = google_service_account.deployer.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.wif_principal_set}/attribute.workflow_ref/${var.github_repository}/.github/workflows/${each.value}@refs/heads/main"
}

resource "google_artifact_registry_repository_iam_member" "deployer_push" {
  project    = var.project_id
  location   = google_artifact_registry_repository.images[var.service_name].location
  repository = google_artifact_registry_repository.images[var.service_name].repository_id
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_cloud_run_v2_service_iam_member" "deployer_run" {
  project  = var.project_id
  name     = google_cloud_run_v2_service.main.name
  location = google_cloud_run_v2_service.main.location
  role     = "roles/run.developer"
  member   = "serviceAccount:${google_service_account.deployer.email}"
}

# The deployer reads the runtime settings it ships (ADR-0215); it could already read them off the
# service.
resource "google_secret_manager_secret_iam_member" "deployer_reads_runtime_settings" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.runtime_settings.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.deployer.email}"
}

# Promote (dev-and-prod, on prod): release.yml, as this identity, checks the dev digest exists
# before traffic moves (cloud-run-release-check, AI-390) and tags it release-<hex> so the dev
# repo's cleanup keeps what prod runs (AI-389). No tag-only predefined role exists, so writer on
# that one repo; dev deploys only the digest its own build pushed.
resource "google_artifact_registry_repository_iam_member" "promote_source_tag" {
  count      = var.promote_source_repository == null ? 0 : 1
  project    = var.promote_source_repository.project_id
  location   = var.promote_source_repository.location
  repository = var.promote_source_repository.repository
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.deployer.email}"
}

# Cloud Run checks actAs on the revision's runtime identity: this one only, so a deploy can't
# switch the service to another identity.
resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.deployer.email}"
}

# ── Preview deployer (ADR-0114 "PR previews"; runs unmerged PR code) ──────

resource "google_service_account" "preview_deployer" {
  count        = local.preview
  project      = var.project_id
  account_id   = "${var.service_name}-pr-deploy"
  display_name = "Deployer: ${local.preview_name} from PRs"
  description  = "pull_request runs of ${var.github_repository}; ${local.preview_name} only (AI-201)"

  depends_on = [google_project_service.apis]
}

# ADR-0637: only pull_request jobs in the repo's `preview` environment, so the secrets check
# decides: a PR that edits preview.yml or another protected path gets no token. Same-repo PRs
# only: GitHub gives fork pull_request runs no id-token, and the provider's condition refuses any
# other repo. pull_request_target is a different event_name.
resource "google_service_account_iam_member" "preview_deployer_wif" {
  count              = local.preview
  service_account_id = google_service_account.preview_deployer[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.wif_principal_set}/attribute.preview_deploy/yes"
}

resource "google_artifact_registry_repository_iam_member" "preview_deployer_push" {
  count      = local.preview
  project    = var.project_id
  location   = google_artifact_registry_repository.images[local.preview_name].location
  repository = google_artifact_registry_repository.images[local.preview_name].repository_id
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.preview_deployer[0].email}"
}

resource "google_cloud_run_v2_service_iam_member" "preview_deployer_run" {
  count    = local.preview
  project  = var.project_id
  name     = google_cloud_run_v2_service.preview[0].name
  location = google_cloud_run_v2_service.preview[0].location
  role     = "roles/run.developer"
  member   = "serviceAccount:${google_service_account.preview_deployer[0].email}"
}

resource "google_service_account_iam_member" "preview_deployer_acts_as_runtime" {
  count              = local.preview
  service_account_id = google_service_account.preview_runtime[0].name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.preview_deployer[0].email}"
}

# ── Preview check (ADR-0386, AI-876; AI-1144): opens a PR preview, nothing else ──

resource "google_service_account" "preview_check" {
  count        = local.preview
  project      = var.project_id
  account_id   = "${var.service_name}-pr-check"
  display_name = "Preview check: invokes ${local.preview_name}"
  description  = "agent-run.yml preview-check job on main of ${var.github_repository}; invoke ${local.preview_name} only (AI-876)"

  depends_on = [google_project_service.apis]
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

# ── Runtime identities: project roles in this project only ───────────────────

resource "google_service_account" "runtime" {
  project      = var.project_id
  account_id   = "${var.service_name}-run"
  display_name = "Runtime: ${var.service_name}"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "runtime" {
  for_each = toset(concat(["roles/logging.logWriter", "roles/cloudtrace.agent"], var.runtime_project_roles))
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.runtime.email}"
}

# PR code runs as this identity, possibly in the prod project (prod-only): logs and traces only,
# never runtime_project_roles, so it reaches no data the main service can.
resource "google_service_account" "preview_runtime" {
  count        = local.preview
  project      = var.project_id
  account_id   = "${var.service_name}-pr-run"
  display_name = "Runtime: ${local.preview_name} (no data access)"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "preview_runtime" {
  for_each = var.preview_enabled ? toset(["roles/logging.logWriter", "roles/cloudtrace.agent"]) : toset([])
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.preview_runtime[0].email}"
}
