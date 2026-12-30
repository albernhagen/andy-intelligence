# Production alerts to the control plane (AI-1348, ADR-0657). A Pub/Sub topic that Cloud Monitoring
# notifies, and a push subscription that posts each incident to the control plane's alert route
# with a Google ID token for a dedicated service account. That account's email is the project's
# alert identity in andy-intelligence (AI-1347): the route accepts only that email.
# Called by project-env for prod (alert_push_endpoint); a project without project-env (deploy kind
# none) calls it from its own Terraform. Runbook: andy-intelligence docs/runbooks/alert-tickets.md.

terraform {
  required_version = ">= 1.16, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.8"
    }
  }
}

locals {
  # Cost cap (ADR-0028): fixed, not variables. A message the route refuses is retried with backoff
  # and dropped after a day; incidents are a few KB, far inside Pub/Sub's 10 GiB free a month.
  retention        = "86400s"
  min_backoff      = "10s"
  max_backoff      = "600s"
  ack_deadline     = 30
  oidc_audience    = coalesce(var.oidc_audience, var.push_endpoint)
  pubsub_agent     = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
  monitoring_agent = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-monitoring-notification.iam.gserviceaccount.com"
}

data "google_project" "this" {
  project_id = var.project_id
}

resource "google_project_service" "pubsub" {
  project            = var.project_id
  service            = "pubsub.googleapis.com"
  disable_on_destroy = false
}

# Holds no role. Pub/Sub's service agent signs its tokens; nothing else can.
resource "google_service_account" "push" {
  project      = var.project_id
  account_id   = var.name
  display_name = "Alert push to Andy Intelligence"
  description  = "Signs the ID token on production alert pushes to ${var.push_endpoint} (AI-1348). No roles."
}

resource "google_service_account_iam_member" "pubsub_token_creator" {
  service_account_id = google_service_account.push.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = local.pubsub_agent

  depends_on = [google_project_service.pubsub]
}

resource "google_pubsub_topic" "alerts" {
  project = var.project_id
  name    = var.name

  message_retention_duration = local.retention

  depends_on = [google_project_service.pubsub]
}

resource "google_monitoring_notification_channel" "pubsub" {
  project      = var.project_id
  display_name = "Andy Intelligence alert tickets"
  type         = "pubsub"
  labels = {
    topic = google_pubsub_topic.alerts.id
  }
}

# Monitoring creates its notification service agent with the project's first Pub/Sub channel, so
# the grant waits for the channel. Either agent can lag a fresh API enable; a re-apply fixes that.
resource "google_pubsub_topic_iam_member" "monitoring_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.alerts.name
  role    = "roles/pubsub.publisher"
  member  = local.monitoring_agent

  depends_on = [google_monitoring_notification_channel.pubsub]
}

resource "google_pubsub_subscription" "push" {
  project = var.project_id
  name    = "${var.name}-push"
  topic   = google_pubsub_topic.alerts.id

  ack_deadline_seconds       = local.ack_deadline
  message_retention_duration = local.retention

  push_config {
    push_endpoint = var.push_endpoint
    oidc_token {
      service_account_email = google_service_account.push.email
      audience              = local.oidc_audience
    }
  }

  retry_policy {
    minimum_backoff = local.min_backoff
    maximum_backoff = local.max_backoff
  }

  # Never expire for inactivity: a quiet month must not delete the subscription.
  expiration_policy {
    ttl = ""
  }

  depends_on = [google_service_account_iam_member.pubsub_token_creator]
}
