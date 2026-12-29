# Plan-only tests with a mocked google provider (AI-1348): no credentials, no cloud calls.
# Run: terraform -chdir=infra/modules/project-alert-channel init -backend=false && terraform -chdir=infra/modules/project-alert-channel test

mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
  mock_resource "google_service_account" {
    override_during = plan
    defaults = {
      name  = "projects/example-prod-000000/serviceAccounts/ai-alerts-push@example-prod-000000.iam.gserviceaccount.com"
      email = "ai-alerts-push@example-prod-000000.iam.gserviceaccount.com"
    }
  }
  mock_resource "google_pubsub_topic" {
    override_during = plan
    defaults = {
      id = "projects/example-prod-000000/topics/ai-alerts-push"
    }
  }
  mock_resource "google_monitoring_notification_channel" {
    override_during = plan
    defaults = {
      id = "projects/example-prod-000000/notificationChannels/222"
    }
  }
}

variables {
  project_id    = "example-prod-000000"
  push_endpoint = "https://ai.example.com/alerts/incidents"
}

run "given_an_endpoint_when_planned_then_push_signs_with_its_own_account_for_the_endpoint" {
  command = plan

  assert {
    condition     = google_pubsub_subscription.push.push_config[0].push_endpoint == "https://ai.example.com/alerts/incidents"
    error_message = "The subscription must push to push_endpoint."
  }
  assert {
    condition     = google_pubsub_subscription.push.push_config[0].oidc_token[0].service_account_email == google_service_account.push.email && google_pubsub_subscription.push.push_config[0].oidc_token[0].audience == "https://ai.example.com/alerts/incidents"
    error_message = "The push must sign an ID token for the module's own account, audience = push_endpoint (what the route checks)."
  }
  assert {
    condition     = google_pubsub_subscription.push.topic == google_pubsub_topic.alerts.id
    error_message = "The subscription must read the module's topic."
  }
  assert {
    condition     = google_monitoring_notification_channel.pubsub.type == "pubsub" && google_monitoring_notification_channel.pubsub.labels.topic == google_pubsub_topic.alerts.id
    error_message = "The notification channel must be a pubsub channel on the module's topic."
  }
}

run "given_an_audience_when_planned_then_token_uses_it" {
  command = plan

  variables {
    oidc_audience = "https://ai.example.com"
  }

  assert {
    condition     = google_pubsub_subscription.push.push_config[0].oidc_token[0].audience == "https://ai.example.com"
    error_message = "oidc_audience, when set, must be the token's audience."
  }
}

run "given_defaults_when_planned_then_grants_are_on_the_topic_and_the_account_only" {
  command = plan

  assert {
    condition     = google_pubsub_topic_iam_member.monitoring_publisher.role == "roles/pubsub.publisher" && google_pubsub_topic_iam_member.monitoring_publisher.member == "serviceAccount:service-123456789012@gcp-sa-monitoring-notification.iam.gserviceaccount.com" && google_pubsub_topic_iam_member.monitoring_publisher.topic == google_pubsub_topic.alerts.name
    error_message = "Only Monitoring's notification agent may publish, and only to the module's topic."
  }
  assert {
    condition     = google_service_account_iam_member.pubsub_token_creator.role == "roles/iam.serviceAccountTokenCreator" && google_service_account_iam_member.pubsub_token_creator.member == "serviceAccount:service-123456789012@gcp-sa-pubsub.iam.gserviceaccount.com" && google_service_account_iam_member.pubsub_token_creator.service_account_id == google_service_account.push.name
    error_message = "Only Pub/Sub's service agent may mint tokens, and only for the push account."
  }
}

run "given_defaults_when_planned_then_delivery_is_capped" {
  command = plan

  assert {
    condition     = google_pubsub_subscription.push.message_retention_duration == "86400s" && google_pubsub_topic.alerts.message_retention_duration == "86400s"
    error_message = "Cost cap (ADR-0028): messages kept at most 1 day."
  }
  assert {
    condition     = google_pubsub_subscription.push.retry_policy[0].minimum_backoff == "10s" && google_pubsub_subscription.push.retry_policy[0].maximum_backoff == "600s"
    error_message = "Refused pushes must back off exponentially (10s to 10 min)."
  }
  assert {
    condition     = google_pubsub_subscription.push.expiration_policy[0].ttl == ""
    error_message = "The subscription must never expire for inactivity."
  }
}

run "given_defaults_when_planned_then_outputs_name_channel_and_account" {
  command = plan

  assert {
    condition     = output.notification_channel_id == "projects/example-prod-000000/notificationChannels/222"
    error_message = "notification_channel_id must be the pubsub channel."
  }
  assert {
    condition     = output.service_account_email == "ai-alerts-push@example-prod-000000.iam.gserviceaccount.com"
    error_message = "service_account_email must be the push account (the project's alert identity)."
  }
}

run "given_an_http_endpoint_when_planned_then_validation_fails" {
  command = plan

  variables {
    push_endpoint = "http://ai.example.com/alerts/incidents"
  }

  expect_failures = [var.push_endpoint]
}
