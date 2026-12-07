# Cloud Run services with ADR-0028 caps: scale to zero, max instances, concurrency, timeout.
# Main service (AI-575, ADR-0215), as in infra/control-plane: Terraform owns the settings but
# writes them to a secret; each deploy (cloud-run-safe-deploy `settings-secret`) ships them with
# its image through the smoke test. Terraform ignores the template and traffic, so an apply never
# makes or routes a revision. Env stays the app's own: the settings leave it alone.

locals {
  runtime_settings = {
    version        = 1
    serviceAccount = google_service_account.runtime.email
    timeout        = "${var.request_timeout_seconds}s"
    concurrency    = var.concurrency
    minInstances   = 0
    maxInstances   = var.max_instances
    cpu            = var.cpu
    memory         = var.memory
    cpuIdle        = true
  }
}

resource "google_secret_manager_secret" "runtime_settings" {
  project   = var.project_id
  secret_id = "${var.service_name}-runtime-settings"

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

resource "google_cloud_run_v2_service" "main" {
  project              = var.project_id
  name                 = var.service_name
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_ALL"
  invoker_iam_disabled = var.allow_unauthenticated
  deletion_protection  = true

  # Creation only (ADR-0215): the first, placeholder revision. Deploys own it from then on.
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
    # Terraform sends its state's template and traffic with any update: owning any part of the
    # template let an apply make and route a revision (Dec 6, AI-575).
    ignore_changes = [
      template,
      traffic,
      client,
      client_version,
    ]
  }

  depends_on = [google_project_service.apis]
}

# PR previews (ADR-0114; Terraform still owns their template: a preview serves only its pr-<n>
# tags, so a Terraform-made revision reaches no one): each same-repo PR gets a no-traffic revision tagged pr-<n> (at most 10,
# kept by the deploy action). One instance by default across all of them.
resource "google_cloud_run_v2_service" "preview" {
  count                = local.preview
  project              = var.project_id
  name                 = local.preview_name
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_ALL"
  invoker_iam_disabled = var.preview_allow_unauthenticated
  deletion_protection  = false

  template {
    revision                         = null
    service_account                  = google_service_account.preview_runtime[0].email
    timeout                          = "${var.request_timeout_seconds}s"
    max_instance_request_concurrency = var.concurrency

    scaling {
      min_instance_count = 0
      max_instance_count = var.preview_max_instances
    }

    containers {
      image = "us-docker.pkg.dev/cloudrun/container/hello"
      resources {
        limits = {
          cpu    = var.cpu
          memory = var.memory
        }
        cpu_idle = true
      }
    }
  }

  lifecycle {
    ignore_changes = [
      template[0].containers[0].image,
      template[0].labels,
      traffic,
      client,
      client_version,
    ]
  }

  depends_on = [google_project_service.apis]
}
