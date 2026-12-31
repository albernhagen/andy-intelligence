# Terraform applies from GitHub after merge (AI-1370; ADR-0658, ADR-0665). Only the environment
# that holds the root's state sets var.terraform_apply (prod); its two identities then cover every
# project the root manages. The workflow is the managed project's terraform-apply.yml, which calls
# platform/actions/terraform-apply: adds and updates of known-safe types apply as tf-apply by
# themselves; destroys, replaces, access changes and other types wait for Andy in apply-approval.
# Billing account grants (budgets) need a billing administrator, so the guided deploy makes them
# (AI-1376), never Terraform.

locals {
  terraform_apply = var.terraform_apply == null ? 0 : 1
  # The projects the root manages: this one and the others it names.
  terraform_projects = var.terraform_apply == null ? [] : concat([var.project_id], var.terraform_apply.other_project_ids)
  # Roles that read a whole project for a plan (as infra/bootstrap's tf-check).
  terraform_plan_roles = [
    "roles/viewer",
    "roles/iam.securityReviewer",
    "roles/secretmanager.viewer",
    # Providers bill API calls to the project (user_project_override).
    "roles/serviceusage.serviceUsageConsumer",
  ]
  terraform_plan_grants = { for pair in setproduct(local.terraform_projects, local.terraform_plan_roles) : "${pair[0]} ${pair[1]}" => { project = pair[0], role = pair[1] } }
}

# ── tf-check: plans on main before any apply; reads only ────────────────────

resource "google_service_account" "tf_check" {
  count        = local.terraform_apply
  project      = var.project_id
  account_id   = "${var.service_name}-tf-check"
  display_name = "Terraform plan on main before apply (read-only)"
  description  = "terraform-apply.yml check job on main of ${var.github_repository}, environment apply (AI-1370)"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "tf_check" {
  for_each = local.terraform_plan_grants
  project  = each.value.project
  role     = each.value.role
  member   = "serviceAccount:${google_service_account.tf_check[0].email}"
}

resource "google_storage_bucket_iam_member" "tf_check_state" {
  count  = local.terraform_apply
  bucket = var.terraform_apply.state_bucket
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.tf_check[0].email}"
}

resource "google_service_account_iam_member" "tf_check_wif" {
  count              = local.terraform_apply
  service_account_id = google_service_account.tf_check[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.wif_principal_set}/attribute.apply_check/yes"
}

# ── tf-apply: applies the plan tf-check showed; owner, as Andy is ───────────

resource "google_service_account" "tf_apply" {
  count        = local.terraform_apply
  project      = var.project_id
  account_id   = "${var.service_name}-tf-apply"
  display_name = "Terraform apply from main"
  description  = "terraform-apply.yml apply jobs on main of ${var.github_repository}, environments apply and apply-approval (AI-1370)"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "tf_apply" {
  for_each = toset(local.terraform_projects)
  project  = each.value
  role     = "roles/owner"
  member   = "serviceAccount:${google_service_account.tf_apply[0].email}"
}

resource "google_storage_bucket_iam_member" "tf_apply_state" {
  count  = local.terraform_apply
  bucket = var.terraform_apply.state_bucket
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.tf_apply[0].email}"
}

resource "google_service_account_iam_member" "tf_apply_wif" {
  count              = local.terraform_apply
  service_account_id = google_service_account.tf_apply[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.wif_principal_set}/attribute.applies/yes"
}
