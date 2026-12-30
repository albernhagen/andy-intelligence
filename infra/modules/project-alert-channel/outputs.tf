output "notification_channel_id" {
  description = "Monitoring notification channel on the topic: add it to the alert policies that should open tickets."
  value       = google_monitoring_notification_channel.pubsub.id
}

output "service_account_email" {
  description = "The push's service account: set it as the project's alert identity in andy-intelligence (alertIdentity)."
  value       = google_service_account.push.email
}

output "topic_id" {
  description = "The Pub/Sub topic Monitoring publishes incidents to."
  value       = google_pubsub_topic.alerts.id
}
