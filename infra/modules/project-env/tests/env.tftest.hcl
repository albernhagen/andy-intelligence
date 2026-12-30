# Plan-only tests with a mocked google provider (AI-201: M6.16): no credentials, no cloud calls.
# Run: terraform -chdir=infra/modules/project-env init -backend=false && terraform -chdir=infra/modules/project-env test

mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
  mock_resource "google_iam_workload_identity_pool" {
    override_during = plan
    defaults = {
      name = "projects/123456789012/locations/global/workloadIdentityPools/github"
    }
  }
  mock_resource "google_service_account" {
    override_during = plan
    defaults = {
      name  = "projects/example-prod-000000/serviceAccounts/sa@example-prod-000000.iam.gserviceaccount.com"
      email = "sa@example-prod-000000.iam.gserviceaccount.com"
    }
  }
}

# Every other service account shares the mock's email; the main deployer gets its own, so a grant
# that names the wrong identity fails.
override_resource {
  target          = google_service_account.deployer
  override_during = plan
  values = {
    name  = "projects/example-prod-000000/serviceAccounts/example-deploy@example-prod-000000.iam.gserviceaccount.com"
    email = "example-deploy@example-prod-000000.iam.gserviceaccount.com"
  }
}

variables {
  project_id            = "example-prod-000000"
  service_name          = "example"
  github_repository     = "example-owner/example-app"
  github_repository_id  = "123456789"
  alert_email           = "alerts@example.com"
  runtime_project_roles = ["roles/datastore.user"]
}

run "given_defaults_when_planned_then_main_deployer_bound_only_to_deploy_and_release_on_main" {
  command = plan

  assert {
    condition = toset([for b in google_service_account_iam_member.deployer_wif : b.member]) == toset([
      "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/github/attribute.workflow_ref/example-owner/example-app/.github/workflows/deploy.yml@refs/heads/main",
      "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/github/attribute.workflow_ref/example-owner/example-app/.github/workflows/release.yml@refs/heads/main",
    ])
    error_message = "The main deployer must federate only from deploy.yml and release.yml on refs/heads/main."
  }
  assert {
    condition     = google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository == 'example-owner/example-app' && assertion.repository_id == '123456789'"
    error_message = "The provider must accept tokens from the one repo, pinned by name and ID."
  }
}

run "given_defaults_when_planned_then_preview_deployer_bound_to_pull_request_on_preview_only" {
  command = plan

  assert {
    condition     = google_service_account_iam_member.preview_deployer_wif[0].member == "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/github/attribute.preview_deploy/yes"
    error_message = "The preview deployer must federate only through attribute.preview_deploy (ADR-0637)."
  }
  assert {
    condition     = google_iam_workload_identity_pool_provider.github.attribute_mapping["attribute.preview_deploy"] == "assertion.event_name == 'pull_request' && (assertion.sub == 'repo:example-owner/example-app:environment:preview' || assertion.sub == 'repo:example-owner@' + assertion.repository_owner_id + '/example-app@123456789:environment:preview') ? 'yes' : 'no'"
    error_message = "attribute.preview_deploy must compare the whole subject, in both formats, for pull_request jobs in environment preview; a suffix match lets an environment named x:environment:preview in (ADR-0637)."
  }
  assert {
    condition     = google_cloud_run_v2_service_iam_member.preview_deployer_run[0].name == "example-preview"
    error_message = "The preview deployer's run.developer must be on the preview service only."
  }
  assert {
    condition     = google_artifact_registry_repository_iam_member.preview_deployer_push[0].repository == "example-preview"
    error_message = "The preview deployer must push only to the preview repo."
  }
  assert {
    condition     = google_cloud_run_v2_service_iam_member.deployer_run.name == "example"
    error_message = "The main deployer's run.developer must be on the main service."
  }
}

run "given_runtime_roles_when_planned_then_preview_runtime_gets_none_of_them" {
  command = plan

  assert {
    condition     = contains(keys(google_project_iam_member.runtime), "roles/datastore.user")
    error_message = "The main runtime identity should get runtime_project_roles."
  }
  assert {
    condition     = toset(keys(google_project_iam_member.preview_runtime)) == toset(["roles/logging.logWriter", "roles/cloudtrace.agent"])
    error_message = "The preview runtime identity must get logs and traces only."
  }
}

run "given_defaults_when_planned_then_services_are_capped_and_scale_to_zero" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.main.template[0].scaling[0].min_instance_count == 0 && google_cloud_run_v2_service.main.template[0].scaling[0].max_instance_count == 2
    error_message = "The main service must scale to zero with at most 2 instances."
  }
  assert {
    condition     = google_cloud_run_v2_service.preview[0].template[0].scaling[0].max_instance_count == 1
    error_message = "The preview service must be capped at 1 instance."
  }
  assert {
    condition     = google_cloud_run_v2_service.main.template[0].timeout == "60s" && google_cloud_run_v2_service.main.template[0].max_instance_request_concurrency == 80
    error_message = "The main service must cap timeout and concurrency."
  }
  assert {
    condition     = length(google_monitoring_alert_policy.usage) == 6
    error_message = "All six M1.15 usage alerts should be planned."
  }
}

run "given_defaults_when_planned_then_deploys_get_the_settings_and_only_the_deployer_reads_them" {
  command = plan

  assert {
    condition = jsondecode(nonsensitive(google_secret_manager_secret_version.runtime_settings.secret_data)) == {
      version        = 1
      serviceAccount = "sa@example-prod-000000.iam.gserviceaccount.com"
      timeout        = "60s"
      concurrency    = 80
      minInstances   = 0
      maxInstances   = 2
      cpu            = "1"
      memory         = "512Mi"
      cpuIdle        = true
    }
    error_message = "The runtime settings secret must carry the capped settings deploys ship (ADR-0215)."
  }
  assert {
    condition     = google_secret_manager_secret.runtime_settings.secret_id == "example-runtime-settings" && output.runtime_settings_secret == "example-runtime-settings"
    error_message = "The settings secret must be <service>-runtime-settings."
  }
  assert {
    condition     = google_secret_manager_secret_iam_member.deployer_reads_runtime_settings.member == "serviceAccount:example-deploy@example-prod-000000.iam.gserviceaccount.com" && google_secret_manager_secret_iam_member.deployer_reads_runtime_settings.role == "roles/secretmanager.secretAccessor"
    error_message = "Only the main deployer reads the settings secret."
  }
}

run "given_defaults_when_planned_then_main_is_public_preview_is_private_and_releases_are_kept" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.main.invoker_iam_disabled == true && google_cloud_run_v2_service.preview[0].invoker_iam_disabled == false
    error_message = "The main service should skip Cloud Run IAM (safe-deploy smoke tests call it without a token); the preview must keep it."
  }
  assert {
    condition     = contains([for p in google_artifact_registry_repository.images["example"].cleanup_policies : p.id], "keep-tagged-releases")
    error_message = "Images tagged release-* must be kept by the cleanup policy."
  }
}

run "given_defaults_when_planned_then_preview_check_invokes_the_preview_only" {
  command = plan

  assert {
    condition     = google_service_account_iam_member.preview_check_wif[0].member == "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/github/attribute.preview_check/yes"
    error_message = "The preview check must federate only through attribute.preview_check (ADR-0386)."
  }
  assert {
    condition     = google_cloud_run_v2_service_iam_member.preview_check_invoker[0].name == "example-preview" && google_cloud_run_v2_service_iam_member.preview_check_invoker[0].role == "roles/run.invoker"
    error_message = "The preview check gets run.invoker on the preview service only."
  }
  assert {
    condition     = google_iam_workload_identity_pool_provider.github.attribute_mapping["attribute.preview_check"] == "assertion.workflow_ref == 'example-owner/example-app/.github/workflows/agent-run.yml@refs/heads/main' && (assertion.sub == 'repo:example-owner/example-app:environment:preview-check' || assertion.sub == 'repo:example-owner@' + assertion.repository_owner_id + '/example-app@123456789:environment:preview-check') ? 'yes' : 'no'"
    error_message = "attribute.preview_check must be yes only for agent-run.yml on main in environment preview-check, in either subject format (AI-1316)."
  }
}

run "given_preview_disabled_when_planned_then_no_preview_resources" {
  command = plan

  variables {
    preview_enabled = false
  }

  assert {
    condition     = length(google_cloud_run_v2_service.preview) == 0 && length(google_service_account.preview_deployer) == 0 && length(google_service_account.preview_check) == 0 && length(google_artifact_registry_repository.images) == 1
    error_message = "preview_enabled = false should plan no preview service, deployer or repo."
  }
}

run "given_promote_from_dev_when_planned_then_service_agent_reads_that_repo_only" {
  command = plan

  variables {
    promote_source_repository = {
      project_id = "example-dev-000000"
      location   = "us-central1"
      repository = "example"
    }
  }

  assert {
    condition     = google_artifact_registry_repository_iam_member.promote_source_read[0].project == "example-dev-000000" && google_artifact_registry_repository_iam_member.promote_source_read[0].role == "roles/artifactregistry.reader" && google_artifact_registry_repository_iam_member.promote_source_read[0].member == "serviceAccount:service-123456789012@serverless-robot-prod.iam.gserviceaccount.com"
    error_message = "Promote should give only this project's Cloud Run service agent read on the dev repo."
  }
  assert {
    condition     = google_artifact_registry_repository_iam_member.promote_source_tag[0].project == "example-dev-000000" && google_artifact_registry_repository_iam_member.promote_source_tag[0].repository == "example" && google_artifact_registry_repository_iam_member.promote_source_tag[0].role == "roles/artifactregistry.writer" && google_artifact_registry_repository_iam_member.promote_source_tag[0].member == "serviceAccount:example-deploy@example-prod-000000.iam.gserviceaccount.com"
    error_message = "Promote should give the main deployer write on the dev repo only, to check the digest (AI-390) and tag it release-* (AI-389)."
  }
}

run "given_no_promote_source_when_planned_then_no_cross_project_access" {
  command = plan

  assert {
    condition     = length(google_artifact_registry_repository_iam_member.promote_source_read) == 0 && length(google_artifact_registry_repository_iam_member.promote_source_tag) == 0
    error_message = "Without promote_source_repository, nothing should reach another project's registry."
  }
}

run "given_a_runtime_role_of_owner_when_planned_then_rejected" {
  command = plan

  variables {
    runtime_project_roles = ["roles/owner"]
  }

  expect_failures = [var.runtime_project_roles]
}

run "given_a_workflow_path_when_planned_then_rejected" {
  command = plan

  variables {
    main_deployer_workflows = ["../../evil.yml"]
  }

  expect_failures = [var.main_deployer_workflows]
}

run "given_defaults_when_planned_then_prod_gets_an_uptime_and_a_5xx_alert" {
  command = plan

  assert {
    condition     = length(module.prod_alerts) == 1 && length(output.alert_policy_names) == 2
    error_message = "A public prod service gets the uptime alert and the 5xx alert (AI-209: M6.19)."
  }
}

run "given_cloud_run_iam_on_when_planned_then_only_the_5xx_alert" {
  command = plan

  variables {
    allow_unauthenticated = false
  }

  assert {
    condition     = length(output.alert_policy_names) == 1
    error_message = "The uptime check sends no identity token, so a service behind Cloud Run IAM gets the 5xx alert only."
  }
}

run "given_prod_alerts_disabled_when_planned_then_no_prod_alerts" {
  command = plan

  variables {
    prod_alerts_enabled = false
  }

  assert {
    condition     = length(module.prod_alerts) == 0 && length(output.alert_policy_names) == 0
    error_message = "A dev environment turns prod alerts off."
  }
}

run "given_defaults_when_planned_then_prod_alerts_also_go_to_the_alert_ticket_channel" {
  command = plan

  assert {
    condition     = length(module.alert_channel) == 1 && module.alert_channel[0].service_account_email == output.alert_identity
    error_message = "Prod must get the alert-ticket channel by default (AI-1348), with its account as output alert_identity."
  }
  assert {
    condition     = length(module.prod_alerts[0].alert_policy_names) == 2
    error_message = "Prod keeps its uptime and 5xx alerts."
  }
}

run "given_no_push_endpoint_when_planned_then_no_alert_ticket_channel" {
  command = plan

  variables {
    alert_push_endpoint = null
  }

  assert {
    condition     = length(module.alert_channel) == 0 && output.alert_identity == null
    error_message = "alert_push_endpoint = null must create none of project-alert-channel's resources."
  }
  assert {
    condition     = length(module.prod_alerts) == 1
    error_message = "Prod alerts still go to the email channel."
  }
}

run "given_prod_alerts_off_when_planned_then_no_alert_ticket_channel" {
  command = plan

  variables {
    prod_alerts_enabled = false
  }

  assert {
    condition     = length(module.alert_channel) == 0 && output.alert_identity == null
    error_message = "A dev environment (prod_alerts_enabled = false) must not get the alert-ticket channel."
  }
}

run "given_defaults_when_planned_then_no_apply_identities" {
  command = plan

  assert {
    condition     = length(google_service_account.tf_apply) == 0 && length(google_service_account.tf_check) == 0
    error_message = "Without terraform_apply the module must create no apply identities (AI-1370)."
  }
}

run "given_terraform_apply_when_planned_then_identities_bound_to_the_apply_workflow_only" {
  command = plan

  variables {
    terraform_apply = {
      state_bucket      = "example-prod-000000-tfstate"
      other_project_ids = ["example-dev-000000"]
    }
  }

  assert {
    condition     = google_service_account_iam_member.tf_apply_wif[0].member == "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/github/attribute.applies/yes"
    error_message = "tf-apply must federate only through attribute.applies."
  }
  assert {
    condition     = google_service_account_iam_member.tf_check_wif[0].member == "principalSet://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/github/attribute.apply_check/yes"
    error_message = "tf-check must federate only through attribute.apply_check."
  }
  assert {
    condition     = toset(keys(google_project_iam_member.tf_apply)) == toset(["example-prod-000000", "example-dev-000000"])
    error_message = "tf-apply must be owner of this project and the other projects the root manages, nothing else."
  }
  assert {
    condition     = alltrue([for g in google_project_iam_member.tf_check : !contains(["roles/owner", "roles/editor"], g.role)]) && length(google_project_iam_member.tf_check) == 8
    error_message = "tf-check must hold the four read roles on both projects and no write role."
  }
  assert {
    condition     = google_storage_bucket_iam_member.tf_check_state[0].role == "roles/storage.objectViewer" && google_storage_bucket_iam_member.tf_apply_state[0].bucket == "example-prod-000000-tfstate"
    error_message = "tf-check reads the state; tf-apply writes it, in the named bucket."
  }
  assert {
    condition     = google_iam_workload_identity_pool_provider.github.attribute_mapping["attribute.applies"] == "assertion.workflow_ref == 'example-owner/example-app/.github/workflows/terraform-apply.yml@refs/heads/main' && (assertion.sub == 'repo:example-owner/example-app:environment:apply' || assertion.sub == 'repo:example-owner@' + assertion.repository_owner_id + '/example-app@123456789:environment:apply' || assertion.sub == 'repo:example-owner/example-app:environment:apply-approval' || assertion.sub == 'repo:example-owner@' + assertion.repository_owner_id + '/example-app@123456789:environment:apply-approval') ? 'yes' : 'no'"
    error_message = "attribute.applies must compare the whole subject in both formats, for terraform-apply.yml on main."
  }
}
