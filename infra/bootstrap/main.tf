# Bootstrap: one-time, applied locally by Andy (ADR-0011).
# Creates the Terraform state bucket, GitHub OIDC federation, and the read-only plan identity.
# Everything else lives in ../control-plane.

terraform {
  required_version = ">= 1.16, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.7"
    }
  }

  # Comment out for a from-scratch bootstrap (the bucket doesn't exist yet); see the runbook.
  backend "gcs" {
    bucket = "andy-intelligence-512400-tfstate"
    prefix = "bootstrap"
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

locals {
  repo_full_name = "${var.github_owner}/${var.github_repo}"
  # AI-1360: the workflow that applies, from main only (the token's workflow_ref claim).
  apply_workflow = "${local.repo_full_name}/.github/workflows/terraform-apply.yml@refs/heads/main"
  # A job in environment `e`, in either subject format (AI-1314), compared whole, never a suffix.
  env_job = {
    for e in ["apply", "apply-approval"] : e => "(assertion.sub == 'repo:${local.repo_full_name}:environment:${e}' || assertion.sub == 'repo:${var.github_owner}@' + assertion.repository_owner_id + '/${var.github_repo}@' + assertion.repository_id + ':environment:${e}')"
  }
  # Roles that read the whole project for a plan (both plan identities).
  plan_roles = [
    "roles/viewer",
    "roles/iam.securityReviewer",
    "roles/secretmanager.viewer",
    # Providers bill API calls to this project (user_project_override); needs serviceusage.services.use.
    "roles/serviceusage.serviceUsageConsumer",
    # Basic Viewer can't read Firebase Security Rules rulesets/releases.
    "roles/firebaserules.viewer",
  ]
}

resource "google_project_service" "apis" {
  for_each = toset([
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "sts.googleapis.com",
    "serviceusage.googleapis.com",
    "storage.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

# ── Terraform state ─────────────────────────────────────────────────────────

resource "google_storage_bucket" "tfstate" {
  name                        = "${var.project_id}-tfstate"
  location                    = upper(var.region)
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  versioning {
    enabled = true
  }

  lifecycle_rule {
    condition {
      num_newer_versions = 20
    }
    action {
      type = "Delete"
    }
  }

  depends_on = [google_project_service.apis]
}

# ── GitHub Actions → GCP via Workload Identity Federation (no keys) ───────────

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-actions"
  display_name                       = "GitHub Actions OIDC"

  attribute_mapping = {
    "google.subject"             = "assertion.sub"
    "attribute.repository"       = "assertion.repository"
    "attribute.repository_owner" = "assertion.repository_owner"
    "attribute.ref"              = "assertion.ref"
    # AI-1280: "yes" only for a job that names the `plan` environment, which the App's secrets
    # check opens to main and to PRs that change no workflow (ADR-0596). Built from `sub`, which
    # every token carries. AI-1314: repos made after 15 July 2026 get GitHub's immutable subject
    # (`repo:owner@<id>/repo@<id>:environment:plan`). Compare the whole subject in either
    # format, never a suffix: a PR job could name its own unguarded environment ending in
    # `:environment:plan`. The ids come from the token's own repository id claims.
    "attribute.plan_env" = "assertion.sub == 'repo:${local.repo_full_name}:environment:plan' || assertion.sub == 'repo:${var.github_owner}@' + assertion.repository_owner_id + '/${var.github_repo}@' + assertion.repository_id + ':environment:plan' ? 'yes' : 'no'"
    # AI-1360: "yes" only for terraform-apply.yml on main AND a job in its environment: `apply`
    # (main only, no reviewer) for the check; `apply` or `apply-approval` (main only, Andy
    # approves) to apply. Another workflow, branch or environment gets "no".
    "attribute.apply_check" = "assertion.workflow_ref == '${local.apply_workflow}' && ${local.env_job["apply"]} ? 'yes' : 'no'"
    "attribute.applies"     = "assertion.workflow_ref == '${local.apply_workflow}' && (${local.env_job["apply"]} || ${local.env_job["apply-approval"]}) ? 'yes' : 'no'"
  }

  # Only tokens minted for this one repository can federate.
  attribute_condition = "assertion.repository == '${local.repo_full_name}'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

# ── Read-only identity CI uses for `terraform plan` on PRs ───────────────────

resource "google_service_account" "tf_plan" {
  account_id   = "tf-plan"
  display_name = "Terraform plan (read-only, CI)"
}

resource "google_project_iam_member" "tf_plan" {
  for_each = toset(local.plan_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.tf_plan.email}"
}

# Plan runs with -lock=false, so read access to state is enough.
resource "google_storage_bucket_iam_member" "tf_plan_state" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.tf_plan.email}"
}

# AI-1280: only the `plan` environment's jobs, not any job on any branch, so a PR that edits a
# workflow can't sign in as the plan identity (the secrets check refuses it the environment).
resource "google_service_account_iam_member" "tf_plan_wif" {
  service_account_id = google_service_account.tf_plan.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.plan_env/yes"
}

# ── Terraform apply from main (AI-1360, ADR-0658) ────────────────────────────
# terraform-apply.yml on main, in two steps. tf-check plans against what is live and can only
# read; tf-apply applies. Neither has a key. infra/bootstrap itself and infra/dns stay local.
# The billing account grants (Billing Account Viewer for both, Costs Manager for tf-apply) need a
# billing administrator, which no CI identity should be, so `pnpm apply-env` makes them.

resource "google_service_account" "tf_check" {
  account_id   = "tf-check"
  display_name = "Terraform plan on main before apply (read-only, CI)"
}

resource "google_project_iam_member" "tf_check" {
  for_each = toset(local.plan_roles)
  project  = var.project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.tf_check.email}"
}

resource "google_storage_bucket_iam_member" "tf_check_state" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.tf_check.email}"
}

resource "google_service_account_iam_member" "tf_check_wif" {
  service_account_id = google_service_account.tf_check.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.apply_check/yes"
}

resource "google_service_account" "tf_apply" {
  account_id   = "tf-apply"
  display_name = "Terraform apply from main (CI)"
}

# control-plane manages IAM, and an identity that can do that can make itself owner anyway.
resource "google_project_iam_member" "tf_apply" {
  project = var.project_id
  role    = "roles/owner"
  member  = "serviceAccount:${google_service_account.tf_apply.email}"
}

resource "google_storage_bucket_iam_member" "tf_apply_state" {
  bucket = google_storage_bucket.tfstate.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.tf_apply.email}"
}

resource "google_service_account_iam_member" "tf_apply_wif" {
  service_account_id = google_service_account.tf_apply.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.applies/yes"
}
