# Control plane: one Cloud Run service (API + MCP + SPA), its identities, Firestore,
# image registry, and Firebase/Identity Platform auth. Applied by Andy after reviewing
# the plan (CI checks the plan on PRs). App image updates are deployed by CI, not Terraform.

terraform {
  required_version = ">= 1.16, < 2.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.8"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "~> 8.8"
    }
  }
  backend "gcs" {
    bucket = "andy-intelligence-512400-tfstate"
    prefix = "control-plane"
  }
}

provider "google" {
  project               = var.project_id
  region                = var.region
  user_project_override = true
  billing_project       = var.project_id
}

provider "google-beta" {
  project               = var.project_id
  region                = var.region
  user_project_override = true
  billing_project       = var.project_id
}

data "google_project" "this" {
  project_id = var.project_id
}

locals {
  service_name   = "control-plane"
  repo_full_name = "${var.github_owner}/${var.github_repo}"
  # Cloud Run's deterministic URL; known before the service exists, so no dependency cycle.
  service_host = "${local.service_name}-${data.google_project.this.number}.${var.region}.run.app"
  # What browsers, Claude and GitHub use (ADR-0044). The run.app host keeps serving but isn't a
  # sign-in domain, OAuth issuer or OIDC audience.
  public_url = "https://${var.custom_domain}"
  wif_pool   = "projects/${data.google_project.this.number}/locations/global/workloadIdentityPools/github"
}

resource "google_project_service" "apis" {
  for_each = toset([
    "artifactregistry.googleapis.com",
    "cloudscheduler.googleapis.com", # weekly model refresh (AI-477), agent token sync (AI-565)
    "cloudtasks.googleapis.com",     # run watchdog queue (M1.2: Ticket core)
    "cloudtrace.googleapis.com",
    "firebase.googleapis.com",
    "firebaserules.googleapis.com",
    "firestore.googleapis.com",
    "identitytoolkit.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com", # usage alerts (ADR-0028)
    "pubsub.googleapis.com",     # budget status topic (AI-1351)
    "run.googleapis.com",
    "secretmanager.googleapis.com", # used from M1 (GitHub App key, OAuth tokens)
  ])
  service            = each.value
  disable_on_destroy = false
}

# ── Images ──────────────────────────────────────────────────────────────────

resource "google_artifact_registry_repository" "images" {
  location               = var.region
  repository_id          = "control-plane"
  format                 = "DOCKER"
  cleanup_policy_dry_run = false

  # Storage cap (AI-1351, ADR-0028): keep the 10 newest images, delete the rest after 7 days.
  # deploy.yml and release.yml still tag prod's image release-<digest hex> (AI-389, template
  # files), but the control plane no longer keeps every release: that kept ~25 GiB ($2.44 a
  # month) and grew with each deploy. Prod always runs one of the newest images, so a cold start
  # still pulls it; a rollback reaches the last 10 images or 7 days, whichever is more.
  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = 10
    }
  }
  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"
    condition {
      older_than = "7d"
    }
  }

  depends_on = [google_project_service.apis]
}

# ── Identities ──────────────────────────────────────────────────────────────

resource "google_service_account" "runtime" {
  account_id   = "control-plane-runtime"
  display_name = "Control plane runtime"
}

resource "google_project_iam_member" "runtime" {
  for_each = toset([
    "roles/logging.logWriter",
    "roles/cloudtrace.agent",
    # verifyIdToken(checkRevoked=true) reads the user record.
    "roles/firebaseauth.viewer",
    # Read/write Firestore documents (no admin: can't change indexes, rules, or the database).
    "roles/datastore.user",
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

# CI deploy identity: push images and roll the Cloud Run service. Nothing else.
resource "google_service_account" "deployer" {
  account_id   = "github-deployer"
  display_name = "GitHub Actions deployer"
}

resource "google_service_account_iam_member" "deployer_wif" {
  service_account_id = google_service_account.deployer.name
  role               = "roles/iam.workloadIdentityUser"
  # Only workflows running on main may deploy.
  member = "principalSet://iam.googleapis.com/${local.wif_pool}/attribute.ref/refs/heads/main"
}

resource "google_artifact_registry_repository_iam_member" "deployer_push" {
  location   = google_artifact_registry_repository.images.location
  repository = google_artifact_registry_repository.images.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_cloud_run_v2_service_iam_member" "deployer_run" {
  name     = google_cloud_run_v2_service.control_plane.name
  location = google_cloud_run_v2_service.control_plane.location
  role     = "roles/run.developer"
  member   = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.deployer.email}"
}

# ── Database: Firestore (ADR-0017) ──────────────────────────────────────────

resource "google_firestore_database" "default" {
  name                    = "(default)" # only the default database gets the free tier
  location_id             = var.region
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"
  deletion_policy         = "ABANDON"
  depends_on              = [google_project_service.apis]
}

# Daily backups kept 7 days (Andy, 2026-11-01). Restore: docs/runbooks/m0-setup.md.
resource "google_firestore_backup_schedule" "daily" {
  database  = google_firestore_database.default.name
  retention = "604800s"
  daily_recurrence {}
}

# MCP OAuth grants (ADR-0039: MCP OAuth facade) carry a `ttl` timestamp; Firestore deletes
# them after it passes (usually within a day). The API ignores expired grants anyway.
resource "google_firestore_field" "oauth_grant_ttl" {
  database   = google_firestore_database.default.name
  collection = "oauthGrants"
  field      = "ttl"
  ttl_config {}
  index_config {} # not queried: no single-field indexes
}

# Server-only access: the Firebase web config is public, so client SDKs must be denied.
# The API uses IAM (runtime SA), which bypasses these rules.
resource "google_firebaserules_ruleset" "firestore_deny_all" {
  source {
    files {
      name    = "firestore.rules"
      content = "rules_version = '2'; service cloud.firestore { match /databases/{database}/documents { match /{document=**} { allow read, write: if false; } } }"
    }
  }
  depends_on = [google_firestore_database.default]
}

resource "google_firebaserules_release" "firestore" {
  name         = "cloud.firestore"
  ruleset_name = "projects/${var.project_id}/rulesets/${google_firebaserules_ruleset.firestore_deny_all.name}"
}

# ── Auth: Firebase + Identity Platform (Google sign-in) ─────────────────────

resource "google_firebase_project" "this" {
  provider   = google-beta
  project    = var.project_id
  depends_on = [google_project_service.apis]
}

resource "google_firebase_web_app" "ui" {
  provider        = google-beta
  project         = var.project_id
  display_name    = "andy-intelligence UI"
  deletion_policy = "DELETE"
  depends_on      = [google_firebase_project.this]
}

data "google_firebase_web_app_config" "ui" {
  provider   = google-beta
  project    = var.project_id
  web_app_id = google_firebase_web_app.ui.app_id
}

resource "google_identity_platform_config" "this" {
  project = var.project_id

  authorized_domains = [
    "localhost",
    "${var.project_id}.firebaseapp.com",
    var.custom_domain,
  ]

  # Google sign-in only. The API returns these disabled blocks; declaring them keeps plans clean.
  sign_in {
    allow_duplicate_emails = false

    email {
      enabled           = false
      password_required = false
    }

    phone_number {
      enabled = false
    }
  }

  depends_on = [google_project_service.apis, google_firebase_project.this]
}

# NOTE: the Google sign-in provider itself is enabled manually in the console, because it
# needs an OAuth client and Google's OAuth client APIs can't be driven from Terraform.
# See docs/runbooks/m0-setup.md.

# ── Service ─────────────────────────────────────────────────────────────────

# ── Custom domain (ADR-0044) ────────────────────────────────────────────────
# Preview feature, $0 (a load balancer would be ~$18/month). The account that applies this must
# be a verified Search Console owner of the apex domain; the CNAME and verification TXT live in
# infra/dns. Google issues the certificate once the CNAME resolves (usually ~15 min, up to 24 h).

resource "google_cloud_run_domain_mapping" "public" {
  name     = var.custom_domain
  location = var.region

  metadata {
    namespace = var.project_id
  }

  # A plain name, not a reference to the service: a reference would make the service a dependency,
  # so the runbook's targeted apply of this mapping would also switch PUBLIC_URL before the
  # certificate exists (runbook custom-domain.md §3).
  spec {
    route_name = local.service_name
  }
}

# Runtime settings (AI-575, ADR-0215): Terraform owns them but never writes them to the service.
# They go to one secret; each deploy (platform/actions/cloud-run-safe-deploy) reads it and ships
# them with its image through the candidate's smoke test. An apply, even of a plan saved before
# a deploy, then never makes or routes a revision: on Dec 6 one did and rolled prod back.
locals {
  runtime_env = merge(
    {
      GCP_PROJECT_ID       = var.project_id
      ALLOWED_EMAILS       = join(",", var.allowed_emails)
      FIREBASE_API_KEY     = data.google_firebase_web_app_config.ui.api_key
      FIREBASE_AUTH_DOMAIN = data.google_firebase_web_app_config.ui.auth_domain
      # OAuth issuer and MCP resource URL (ADR-0039); MCP is off without it.
      PUBLIC_URL = local.public_url
      # Run watchdog (M1.6b): the queue each run's deadline check goes to, and the identity its
      # OIDC token must be for (§9).
      WATCHDOG_QUEUE         = google_cloud_tasks_queue.run_watchdog.id
      WATCHDOG_INVOKER_EMAIL = google_service_account.tasks_invoker.email
      # Weekly model refresh (AI-477, ADR-0273) and agent token sync (AI-565, ADR-0212): the
      # identity each scheduler's OIDC token must be for.
      MODEL_REFRESH_INVOKER_EMAIL    = google_service_account.model_refresh_scheduler.email
      AGENT_TOKEN_SYNC_INVOKER_EMAIL = google_service_account.token_sync_scheduler.email
      # Hosting cost (AI-1351): the identity the budget topic's push OIDC token must be for.
      BUDGET_PUSH_INVOKER_EMAIL = google_service_account.budget_push.email
    },
    # Email for the Needs-you inbox (AI-77): set only once Andy turns email_enabled on, after
    # adding the API key's version (runbook email-notifications.md). Until then the API sends
    # nothing and logs "email not configured".
    var.email_enabled ? { EMAIL_FROM = var.email_from, EMAIL_TO = var.email_to } : {},
    # Phone notifications (AI-792): set only once Andy sets vapid_public_key, after adding the
    # private key's version (runbook push-notifications.md). Until then push is off.
    local.push_enabled ? { VAPID_PUBLIC_KEY = var.vapid_public_key } : {},
  )
  push_enabled = var.vapid_public_key != ""

  runtime_settings = {
    version = 1
    env     = local.runtime_env
    # Every other env value is masked in deploy logs, which are public (ADR-0015): list a key here
    # only if its value is safe to publish.
    publicEnv = [
      "GCP_PROJECT_ID", "FIREBASE_AUTH_DOMAIN", "PUBLIC_URL", "WATCHDOG_QUEUE",
      "WATCHDOG_INVOKER_EMAIL", "MODEL_REFRESH_INVOKER_EMAIL", "AGENT_TOKEN_SYNC_INVOKER_EMAIL",
      "BUDGET_PUSH_INVOKER_EMAIL",
      # The VAPID public key is public by design: every browser that subscribes is sent it.
      "VAPID_PUBLIC_KEY",
    ]
    secrets = merge(
      var.email_enabled ? {
        RESEND_API_KEY = "${google_secret_manager_secret.resend_api_key.secret_id}:latest"
      } : {},
      local.push_enabled ? {
        VAPID_PRIVATE_KEY = "${google_secret_manager_secret.vapid_private_key.secret_id}:latest"
      } : {},
    )
    serviceAccount = google_service_account.runtime.email
    # Cost caps (ADR-0028): bound billed time per request and requests per instance.
    # 240s (AI-421, ADR-0174): a streamed brief chat turn runs up to 180s (CHAT_LIMITS.timeoutMs),
    # one per project at a time; the app ends every request but an MCP brief_chat turn at 60s.
    timeout      = "240s"
    concurrency  = 80
    minInstances = 0
    maxInstances = 2
    # 512Mi: the API alone (ADR-0273 removed the Claude Code CLI that chat on the subscription ran).
    cpu     = "1"
    memory  = "512Mi"
    cpuIdle = true
  }
}

resource "google_secret_manager_secret" "runtime_settings" {
  secret_id = "${local.service_name}-runtime-settings"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "runtime_settings" {
  secret      = google_secret_manager_secret.runtime_settings.id
  secret_data = jsonencode(local.runtime_settings)

  # A deploy between destroy and create would find no version and keep the old settings.
  lifecycle {
    create_before_destroy = true
  }
}

# The deployer reads the settings it ships; it could already read them off the service.
resource "google_secret_manager_secret_iam_member" "deployer_reads_runtime_settings" {
  secret_id = google_secret_manager_secret.runtime_settings.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_cloud_run_v2_service" "control_plane" {
  name     = local.service_name
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  # App-level auth (Firebase ID tokens + email allow-list) gates every /api route.
  # Cloud Run IAM can't be used: browsers and Claude's MCP connector call it directly (ADR-0010).
  invoker_iam_disabled = true

  # Creation only: the template below makes the first (placeholder) revision. After that deploys
  # own the template and traffic (ADR-0215); change settings in local.runtime_settings.
  template {
    revision                         = null
    service_account                  = local.runtime_settings.serviceAccount
    timeout                          = local.runtime_settings.timeout
    max_instance_request_concurrency = local.runtime_settings.concurrency

    scaling {
      min_instance_count = local.runtime_settings.minInstances
      max_instance_count = local.runtime_settings.maxInstances
    }

    containers {
      # Placeholder until CI pushes the first real image.
      image = "us-docker.pkg.dev/cloudrun/container/hello"

      resources {
        limits = {
          cpu    = local.runtime_settings.cpu
          memory = local.runtime_settings.memory
        }
        cpu_idle = local.runtime_settings.cpuIdle
      }
    }
  }

  lifecycle {
    # Deploys own the whole template (image, settings, revision names, labels) and traffic
    # (ADR-0215, which replaces ADR-0076's split). Terraform sends its state's template and traffic
    # with any update, so owning any part of the template let an apply make and route a revision.
    # Service-level fields (ingress, invoker_iam_disabled) stay Terraform's: apply a change to them
    # with `terraform apply` (fresh refresh), never a plan saved before a deploy.
    ignore_changes = [
      template,
      traffic,
      client,
      client_version,
    ]
  }

  depends_on = [
    google_project_service.apis,
    google_firestore_database.default,
  ]
}

# ── GitHub App (ADR-0041: GitHub App credentials and webhook intake) ─────────────
# Secret containers only. The API writes the versions itself when Andy connects GitHub from
# the UI (ADR-0043: GitHub App setup from the UI), so values never pass through Terraform,
# state, env vars or a terminal. IDs match CODE_HOST_SECRETS in packages/store.

resource "google_secret_manager_secret" "github" {
  for_each  = toset(["github-app-private-key", "github-webhook-secret"])
  secret_id = each.value

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

# The runtime reads these two secrets only (no project-wide accessor role).
resource "google_secret_manager_secret_iam_member" "runtime_reads_github" {
  for_each  = google_secret_manager_secret.github
  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# The setup flow adds versions to these two secrets only (no delete, no IAM, no other secret).
resource "google_secret_manager_secret_iam_member" "runtime_adds_github_versions" {
  for_each  = google_secret_manager_secret.github
  secret_id = each.value.id
  role      = "roles/secretmanager.secretVersionAdder"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# ── Email notifications (AI-77, ADR-0060) ───────────────────────────────────────
# The Resend API key's container only: Andy adds its version by hand (runbook
# email-notifications.md), so the key never passes through Terraform, state or the repo.

resource "google_secret_manager_secret" "resend_api_key" {
  secret_id = "resend-api-key"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

# The runtime reads this secret only; nothing can add versions but Andy.
resource "google_secret_manager_secret_iam_member" "runtime_reads_resend_api_key" {
  secret_id = google_secret_manager_secret.resend_api_key.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# ── Phone notifications (AI-792, ADR-0052) ──────────────────────────────────────
# The VAPID private key's container only: Andy adds its version by hand (runbook
# push-notifications.md), so the key never passes through Terraform, state or the repo. It signs
# every push; alone it reaches no device (a push also needs a stored subscription).

resource "google_secret_manager_secret" "vapid_private_key" {
  secret_id = "vapid-private-key"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

# The runtime reads this secret only; nothing can add versions but Andy.
resource "google_secret_manager_secret_iam_member" "runtime_reads_vapid_private_key" {
  secret_id = google_secret_manager_secret.vapid_private_key.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# ── Claude API chat (AI-423, ADR-0171) ──────────────────────────────────────────
# The Claude API key's container only: Andy adds its version by hand (runbook claude-chat.md),
# so the key never passes through Terraform, state or the repo. The service reads it on each
# chat turn; no version means chat is off. Spend is capped by the ledger (ADR-0129) and by the
# Anthropic workspace's own spend limit.

resource "google_secret_manager_secret" "claude_api_key" {
  secret_id = "claude-api-key"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

# The runtime reads this secret only; nothing can add versions but Andy.
resource "google_secret_manager_secret_iam_member" "runtime_reads_claude_api_key" {
  secret_id = google_secret_manager_secret.claude_api_key.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# ── Agent token for managed repos (AI-565, ADR-0212) ────────────────────────────
# The container for Andy's `claude setup-token` token only: he adds its version by hand (runbook
# github-app.md §11), so the token never passes through Terraform, state or the repo. The sync
# job reads a version only when a managed repo needs it and writes it, sealed, as that repo's
# CLAUDE_CODE_OAUTH_TOKEN secrets.

resource "google_secret_manager_secret" "claude_code_oauth_token" {
  secret_id = "claude-code-oauth-token"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

# The runtime reads this secret's values, only this one; nothing can add versions but Andy.
resource "google_secret_manager_secret_iam_member" "runtime_reads_claude_code_oauth_token" {
  secret_id = google_secret_manager_secret.claude_code_oauth_token.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# ...and its versions' metadata (the latest number), so a run with nothing to write never reads
# the value. Viewer on this one secret: no values, no other secret.
resource "google_secret_manager_secret_iam_member" "runtime_views_claude_code_oauth_token" {
  secret_id = google_secret_manager_secret.claude_code_oauth_token.id
  role      = "roles/secretmanager.viewer"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# Webhook records (codeHostEvents) carry a `ttl` 30 days after receipt; Firestore deletes them
# after it passes (ADR-0028: bounded storage).
resource "google_firestore_field" "code_host_event_ttl" {
  database   = google_firestore_database.default.name
  collection = "codeHostEvents"
  field      = "ttl"
  ttl_config {}
  index_config {} # not queried: no single-field indexes
}

# GitHub calls per project and day (codeHostCallDays, AI-1060) carry a `ttl` 90 days after their
# day; Firestore deletes them after it passes (ADR-0028: bounded storage).
resource "google_firestore_field" "code_host_call_day_ttl" {
  database   = google_firestore_database.default.name
  collection = "codeHostCallDays"
  field      = "ttl"
  ttl_config {}
  index_config {} # not queried: no single-field indexes
}

# ── Logs (ADR-0028) ─────────────────────────────────────────────────────────
# Retention stays at the _Default bucket's 30 days (no resource needed). Drop only the
# noisiest entries: successful request logs for static assets and /health. Errors still log.

resource "google_logging_project_exclusion" "run_noise" {
  name        = "control-plane-request-noise"
  description = "Successful Cloud Run request logs for static assets and /health"
  filter      = <<-EOT
    resource.type = "cloud_run_revision"
    AND resource.labels.service_name = "${local.service_name}"
    AND log_id("run.googleapis.com/requests")
    AND httpRequest.status < 400
    AND (httpRequest.requestUrl : "/assets/" OR httpRequest.requestUrl : "/health")
  EOT

  depends_on = [google_project_service.apis]
}

# ── Usage alerts (ADR-0028, M1.15: Usage alerts) ───────────────────────────
# Budgets lag by hours and nothing in GCP caps egress, Firestore ops or log volume,
# so these fire within minutes of a spike. Thresholds: var.usage_alert_thresholds.

resource "google_monitoring_notification_channel" "alert_email" {
  display_name = "Andy (usage alerts)"
  type         = "email"
  labels = {
    email_address = var.alert_email
  }
  depends_on = [google_project_service.apis]
}

locals {
  # Each alert sums a DELTA metric over a rolling window across all series, then compares.
  usage_alerts = {
    run-requests = {
      name      = "Cloud Run requests spike"
      filter    = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.service_name}\" AND metric.type = \"run.googleapis.com/request_count\""
      window    = "300s"
      threshold = var.usage_alert_thresholds.run_requests_per_5m
      bytes     = false
      what      = "requests in 5 minutes"
    }
    run-sent-bytes = {
      name      = "Cloud Run bytes sent spike"
      filter    = "resource.type = \"cloud_run_revision\" AND resource.labels.service_name = \"${local.service_name}\" AND metric.type = \"run.googleapis.com/container/network/sent_bytes_count\""
      window    = "3600s"
      threshold = var.usage_alert_thresholds.run_sent_bytes_per_hour
      bytes     = true
      what      = "sent in 1 hour (all outbound, not only internet egress)"
    }
    firestore-reads = {
      name      = "Firestore reads spike"
      filter    = "resource.type = \"firestore.googleapis.com/Database\" AND metric.type = \"firestore.googleapis.com/document/read_ops_count\""
      window    = "3600s"
      threshold = var.usage_alert_thresholds.firestore_reads_per_hour
      bytes     = false
      what      = "document reads in 1 hour"
    }
    firestore-writes = {
      name      = "Firestore writes spike"
      filter    = "resource.type = \"firestore.googleapis.com/Database\" AND metric.type = \"firestore.googleapis.com/document/write_ops_count\""
      window    = "3600s"
      threshold = var.usage_alert_thresholds.firestore_writes_per_hour
      bytes     = false
      what      = "document writes in 1 hour"
    }
    firestore-deletes = {
      name      = "Firestore deletes spike"
      filter    = "resource.type = \"firestore.googleapis.com/Database\" AND metric.type = \"firestore.googleapis.com/document/delete_ops_count\""
      window    = "3600s"
      threshold = var.usage_alert_thresholds.firestore_writes_per_hour
      bytes     = false
      what      = "document deletes in 1 hour"
    }
    log-bytes = {
      name      = "Log ingestion spike"
      filter    = "resource.type = \"global\" AND metric.type = \"logging.googleapis.com/billing/bytes_ingested\""
      window    = "3600s"
      threshold = var.usage_alert_thresholds.log_bytes_per_hour
      bytes     = true
      what      = "of logs ingested in 1 hour (free tier: 50 GiB/month)"
    }
  }
}

resource "google_monitoring_alert_policy" "usage" {
  for_each = local.usage_alerts

  display_name          = "Usage: ${each.value.name}"
  combiner              = "OR"
  severity              = "WARNING"
  notification_channels = [google_monitoring_notification_channel.alert_email.id]

  conditions {
    display_name = "More than ${each.value.bytes ? "${format("%g", each.value.threshold / 1048576)} MiB" : each.value.threshold} ${each.value.what}"
    condition_threshold {
      filter          = each.value.filter
      comparison      = "COMPARISON_GT"
      threshold_value = each.value.threshold
      duration        = "0s"
      aggregations {
        alignment_period     = each.value.window
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "86400s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "Unexpected usage on the andy-intelligence control plane. Check Cloud Run, Firestore and Logs for a loop or abuse. Emergency stop and thresholds: docs/runbooks/billing.md in the repo."
  }

  depends_on = [google_project_service.apis]
}

# ── Config change not recorded (AI-136) ────────────────────────────────────
# A settings write succeeds even when its change-log entry fails; the API then logs this
# ERROR. The message must equal CONFIG_CHANGE_NOT_RECORDED in packages/domain/src/
# config-changes.ts; config-changes.test.ts reads this file and fails if they drift.

resource "google_logging_metric" "config_change_not_recorded" {
  name        = "config-change-not-recorded"
  description = "Settings changes that succeeded without a change-log entry (AI-136)"
  filter      = <<-EOT
    resource.type = "cloud_run_revision"
    AND resource.labels.service_name = "${local.service_name}"
    AND severity = "ERROR"
    AND jsonPayload.component = "projects"
    AND jsonPayload.message = "config change not recorded"
  EOT

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }

  depends_on = [google_project_service.apis]
}

resource "google_monitoring_alert_policy" "config_change_not_recorded" {
  display_name          = "Config change not recorded in the change log"
  combiner              = "OR"
  severity              = "ERROR"
  notification_channels = [google_monitoring_notification_channel.alert_email.id]

  # Any failure in a 5-minute window opens one incident; a threshold condition with no data
  # stays inactive, so it closes on its own and a burst of failures sends one email, not one
  # per failure. No evaluation_missing_data: the API refuses it with duration = "0s".
  conditions {
    display_name = "At least one unrecorded config change in 5 minutes"
    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.config_change_not_recorded.name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"
      aggregations {
        alignment_period     = "300s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
      trigger {
        count = 1
      }
    }
  }

  alert_strategy {
    auto_close = "86400s"
  }

  documentation {
    mime_type = "text/markdown"
    content   = "A project-settings change succeeded but its change-log entry was not written, so the log has a gap. In Logs Explorer, search jsonPayload.message=\"config change not recorded\": each entry has projectId, diff, by and error. Steps: docs/runbooks/billing.md section 7 in the repo."
  }
}


# ── Run watchdog queue (ARCHITECTURE §7.1; used from M1.6: Claude Code executor) ──
# One task per dispatched run, delivered at the run's deadline. Capped (ADR-0028): a bug
# that enqueues in a loop can't fan out into unbounded Cloud Run requests.

resource "google_cloud_tasks_queue" "run_watchdog" {
  name     = "run-watchdog"
  location = var.region

  rate_limits {
    max_dispatches_per_second = 5
    max_concurrent_dispatches = 5
  }

  retry_config {
    max_attempts       = 3
    min_backoff        = "10s"
    max_backoff        = "300s"
    max_retry_duration = "3600s"
  }

  depends_on = [google_project_service.apis]
}

# Identity whose OIDC token Cloud Tasks attaches to each delivery; the API checks the token's
# email and audience. It has no roles: it only proves "this call came from our queue".
resource "google_service_account" "tasks_invoker" {
  account_id   = "tasks-invoker"
  display_name = "Cloud Tasks invoker (run watchdog)"
}

# The runtime enqueues watchdog tasks on this queue only...
resource "google_cloud_tasks_queue_iam_member" "runtime_enqueues" {
  name     = google_cloud_tasks_queue.run_watchdog.name
  location = google_cloud_tasks_queue.run_watchdog.location
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:${google_service_account.runtime.email}"
}

# ...and may name the invoker SA as the tasks' identity (actAs on that one SA).
resource "google_service_account_iam_member" "runtime_acts_as_invoker" {
  service_account_id = google_service_account.tasks_invoker.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.runtime.email}"
}

# ── Weekly model refresh (AI-477, ADR-0273) ─────────────────────────────────
# Once a week Cloud Scheduler POSTs /jobs/model-refresh with an OIDC token for this account; the
# API checks the token's email and audience. The job lists Anthropic's models with the Claude API
# key (free) and moves each model alias to its family's newest version. The account has no roles:
# it only proves "this call came from our scheduler". It replaces the model check's job, which
# used to carry the refresh (ADR-0273).
resource "google_service_account" "model_refresh_scheduler" {
  account_id   = "model-refresh-scheduler"
  display_name = "Cloud Scheduler invoker (weekly model refresh)"
}

resource "google_cloud_scheduler_job" "model_refresh" {
  name             = "model-refresh-weekly"
  description      = "Weekly model refresh: move Claude model aliases to the newest versions (AI-477)"
  region           = var.region
  schedule         = "0 6 * * 1" # Mondays 06:00 UTC
  time_zone        = "Etc/UTC"
  attempt_deadline = "120s"

  # One retry: a second refresh in the same week finds nothing new to move.
  retry_config {
    retry_count = 1
  }

  http_target {
    http_method = "POST"
    uri         = "${local.public_url}/jobs/model-refresh"
    oidc_token {
      service_account_email = google_service_account.model_refresh_scheduler.email
      audience              = local.public_url
    }
  }

  depends_on = [google_project_service.apis]
}

# ── Agent token sync (AI-565, ADR-0212) ───────────────────────────────────────
# Every 30 minutes Cloud Scheduler POSTs /jobs/agent-token-sync with an OIDC token for this
# account; the API checks the token's email and audience. The job writes the stored Claude token
# to managed repos that lack this version (at most 25 repos a run, each retried at most hourly).
# The account has no roles: it only proves "this call came from our scheduler".
resource "google_service_account" "token_sync_scheduler" {
  account_id   = "token-sync-scheduler"
  display_name = "Cloud Scheduler invoker (agent token sync)"
}

resource "google_cloud_scheduler_job" "agent_token_sync" {
  name             = "agent-token-sync"
  description      = "Writes the stored Claude token to managed repos that lack it (AI-565)"
  region           = var.region
  schedule         = "*/30 * * * *"
  time_zone        = "Etc/UTC"
  attempt_deadline = "120s"

  # No retry: the next run is 30 minutes away and repeats nothing already written.
  retry_config {
    retry_count = 0
  }

  http_target {
    http_method = "POST"
    uri         = "${local.public_url}/jobs/agent-token-sync"
    oidc_token {
      service_account_email = google_service_account.token_sync_scheduler.email
      audience              = local.public_url
    }
  }

  depends_on = [google_project_service.apis]
}

# ── Hosting cost (AI-1351) ────────────────────────────────────────────────────
# The billing budget (infra/billing, applied after this root) publishes this month's cost to the
# topic below several times a day. This subscription pushes each message to
# /jobs/budget-notification with an OIDC token for this account; the API checks the token's
# email and audience, then stores the cost for Insights → Spend ("This month: $X of $20").
# The account has no roles: it only proves "this push came from our subscription".
resource "google_service_account" "budget_push" {
  account_id   = "budget-push"
  display_name = "Pub/Sub push invoker (budget status, AI-1351)"
}

resource "google_pubsub_topic" "budget" {
  name = "budget-notifications" # infra/billing names it in the budget and the kill switch
  # Messages are only useful while fresh; a day covers a short outage of a subscriber.
  message_retention_duration = "86400s"
  depends_on                 = [google_project_service.apis]
}

# Cloud Billing publishes budget status as this Google-managed identity.
resource "google_pubsub_topic_iam_member" "billing_publishes" {
  topic  = google_pubsub_topic.budget.id
  role   = "roles/pubsub.publisher"
  member = "serviceAccount:billing-budget-alert@system.gserviceaccount.com"
}

resource "google_pubsub_subscription" "budget_push" {
  name  = "budget-notifications-to-api"
  topic = google_pubsub_topic.budget.id

  # A status is only useful while fresh; the next one comes within hours.
  message_retention_duration = "86400s"
  ack_deadline_seconds       = 20
  expiration_policy {
    ttl = "" # never expires
  }
  retry_policy {
    minimum_backoff = "60s"
    maximum_backoff = "600s"
  }

  push_config {
    push_endpoint = "${local.public_url}/jobs/budget-notification"
    oidc_token {
      service_account_email = google_service_account.budget_push.email
      audience              = local.public_url
    }
  }
}
