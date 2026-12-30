output "workload_identity_provider" {
  description = "For google-github-actions/auth `workload_identity_provider` in deploy.yml, release.yml and the preview workflow."
  value       = google_iam_workload_identity_pool_provider.github.name
}

output "deployer_email" {
  description = "Main deployer (deploy.yml, release.yml on main): `service_account` for google-github-actions/auth."
  value       = google_service_account.deployer.email
}

output "preview_deployer_email" {
  description = "Preview deployer (same-repo pull_request runs); null without previews."
  value       = var.preview_enabled ? google_service_account.preview_deployer[0].email : null
}

output "service_name" {
  description = "Main Cloud Run service."
  value       = google_cloud_run_v2_service.main.name
}

output "service_url" {
  description = "Main service URL (the Deployment record's `url` where verification runs)."
  value       = google_cloud_run_v2_service.main.uri
}

output "preview_service_name" {
  description = "Preview Cloud Run service; null without previews."
  value       = var.preview_enabled ? google_cloud_run_v2_service.preview[0].name : null
}

output "runtime_settings_secret" {
  description = "Secret the main service's deploys read their settings from (cloud-run-safe-deploy `settings-secret`, ADR-0215)."
  value       = google_secret_manager_secret.runtime_settings.secret_id
}

output "runtime_email" {
  description = "Main service's runtime identity (project-budget's kill_switch_runtime_sa)."
  value       = google_service_account.runtime.email
}

output "image_repository" {
  description = "Where deploy.yml pushes: <region>-docker.pkg.dev/<project>/<service>."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images[var.service_name].repository_id}"
}

output "preview_image_repository" {
  description = "Where the preview workflow pushes; null without previews."
  value       = var.preview_enabled ? "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images[local.preview_name].repository_id}" : null
}

output "alert_policy_names" {
  description = "Prod uptime and 5xx alert policies (AI-209: M6.19); empty when prod_alerts_enabled is off."
  value       = var.prod_alerts_enabled ? module.prod_alerts[0].alert_policy_names : []
}

output "alert_identity" {
  description = "Service account that signs prod alert pushes (AI-1348): the project's alert identity in andy-intelligence. Null when alert_push_endpoint or prod_alerts_enabled is off."
  value       = local.alert_channel_enabled ? module.alert_channel[0].service_account_email : null
}

output "preview_check_email" {
  description = "Preview check (agent-run.yml preview-check job on main): invokes the preview only; null without previews."
  value       = var.preview_enabled ? google_service_account.preview_check[0].email : null
}

output "preview_service_url" {
  description = "The preview service's own URL; a PR's preview is its pr-<n> tag on this host (the preview check pins to it). Null without previews."
  value       = var.preview_enabled ? google_cloud_run_v2_service.preview[0].uri : null
}

output "tf_check_email" {
  description = "AI-1370: GCP_TF_CHECK_SA for terraform-apply.yml; null unless terraform_apply is set."
  value       = var.terraform_apply == null ? null : google_service_account.tf_check[0].email
}

output "tf_apply_email" {
  description = "AI-1370: GCP_TF_APPLY_SA for terraform-apply.yml; null unless terraform_apply is set."
  value       = var.terraform_apply == null ? null : google_service_account.tf_apply[0].email
}
