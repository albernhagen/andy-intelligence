output "budget_name" {
  description = "Budget resource name (contains the billing account ID; don't paste it anywhere public)."
  value       = google_billing_budget.control_plane.name
  sensitive   = true
}

output "budget_amount_usd" {
  value = var.budget_amount_usd
}

output "kill_switch_topic" {
  description = "Topic the budget publishes to; publish a fake message here to test the switch (billing runbook §4)."
  value       = var.kill_switch_enabled ? google_pubsub_topic.budget.id : null
}

output "budget_topic" {
  description = "Topic the budget publishes its status to; infra/control-plane pushes it to the API (AI-1351)."
  value       = google_pubsub_topic.budget.id
}

output "managed_project_kill_switch_topics" {
  description = "Kill switch topic per managed project entry (null where the switch is off)."
  value       = { for k, m in module.managed_project_budget : k => m.kill_switch_topic }
}
