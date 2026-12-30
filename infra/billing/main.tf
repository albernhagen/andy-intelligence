# Billing guardrails (ADR-0028, ADR-0029): a Cloud Billing budget with email alerts for the
# control-plane project, and the opt-in cost kill switch (kill-switch.tf). Budgets belong to
# the billing account, so they live in their own root. Each managed project environment gets
# its own budget from infra/modules/project-budget (managed_projects, bottom of this file).
# Plans and applies are local only (Andy): CI runs fmt/validate but has no billing access.

terraform {
  required_version = ">= 1.16, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.8"
    }
  }
  backend "gcs" {
    bucket = "andy-intelligence-512400-tfstate"
    prefix = "billing"
  }
}

# The Budget API needs a quota project with user credentials, or it returns 403.
provider "google" {
  project               = var.project_id
  user_project_override = true
  billing_project       = var.project_id
}

data "google_project" "this" {
  project_id = var.project_id
}

resource "google_project_service" "billingbudgets" {
  service            = "billingbudgets.googleapis.com"
  disable_on_destroy = false
}

locals {
  # The API takes whole units plus nanos; this lets the amount be a plain number (e.g. 0.01 for an alert test).
  budget_units = floor(var.budget_amount_usd)
  budget_nanos = floor((var.budget_amount_usd - floor(var.budget_amount_usd)) * 1000000000 + 0.5)
}

# Named `platform` since AI-1424; it was `control_plane`, with no `moved` block on purpose: the
# old budget was linked to `budget-status` before Cloud Billing could publish there and never
# published again (Dec 30). A new budget, created after the grant, links cleanly; the old one
# is deleted in the same apply.
resource "google_billing_budget" "platform" {
  billing_account = var.billing_account_id
  display_name    = "${var.project_id} monthly"

  # This project only, net of credits (free tier, promotions): alert on what is actually billed.
  budget_filter {
    projects               = ["projects/${data.google_project.this.number}"]
    calendar_period        = "MONTH"
    credit_types_treatment = "INCLUDE_ALL_CREDITS"
  }

  amount {
    specified_amount {
      currency_code = "USD"
      units         = tostring(local.budget_units)
      nanos         = local.budget_nanos
    }
  }

  threshold_rules {
    threshold_percent = 0.5
  }
  threshold_rules {
    threshold_percent = 0.9
  }
  threshold_rules {
    threshold_percent = 1.0
  }
  # Email at the kill switch's default limit too, whether or not the switch is on.
  threshold_rules {
    threshold_percent = 1.5
  }
  # Keep this order: the API returns actual-spend rules before forecast ones, and a different
  # order here shows a swap on every plan.
  threshold_rules {
    threshold_percent = 1.0
    spend_basis       = "FORECASTED_SPEND"
  }

  # Threshold emails go to Google's default recipients (the billing account's Billing Account
  # Administrators and Users), so no address is in config. The budget also publishes its status
  # (this month's cost so far) to `local.budget_topic` several times a day: the control plane's
  # hosting cost line reads it (AI-1351), and so does the kill switch when on. Emails stay on.
  all_updates_rule {
    pubsub_topic                   = local.budget_topic
    schema_version                 = "1.0"
    disable_default_iam_recipients = false
  }

  depends_on = [google_project_service.billingbudgets, google_pubsub_topic_iam_member.billing_publishes]
}

# ── Budget status topic (AI-1351) ─────────────────────────────────────────────
# Always on. infra/control-plane owns the topic `budget-status` and the Pub/Sub API, and
# pushes it to the API (hosting cost on Insights → Spend); the opt-in kill switch
# (kill-switch.tf) also triggers on it.
locals {
  budget_topic = "projects/${var.project_id}/topics/budget-status"
}

# Before AI-1351 the kill switch owned a topic `budget-notifications` here (count = 1 when on).
# The budget and the trigger now use `budget-status` from infra/control-plane, so with the
# switch on this root deletes the old topic (the trigger moves first) and drops Pub/Sub from
# its APIs (disable_on_destroy = false: the API stays on). Both are approval-lane changes.

# Cloud Billing publishes budget status as this Google-managed identity. The grant lives here,
# not with the topic: an access change sends this root to terraform-apply.yml's approval lane,
# which applies infra/control-plane (the topic) first. In the auto lane the budget would apply
# before the topic exists.
resource "google_pubsub_topic_iam_member" "billing_publishes" {
  topic  = local.budget_topic
  role   = "roles/pubsub.publisher"
  member = "serviceAccount:billing-budget-alert@system.gserviceaccount.com"
}

# One budget (and opt-in kill switch) per managed project environment (AI-162: M6.14).
module "managed_project_budget" {
  source   = "../modules/project-budget"
  for_each = var.managed_projects

  billing_account_id     = var.billing_account_id
  project_id             = each.value.project_id
  budget_amount_usd      = each.value.budget_amount_usd
  region                 = each.value.region
  kill_switch_enabled    = each.value.kill_switch_enabled
  kill_switch_ratio      = each.value.kill_switch_ratio
  kill_switch_service    = each.value.kill_switch_service
  kill_switch_runtime_sa = each.value.kill_switch_runtime_sa

  depends_on = [google_project_service.billingbudgets]
}
