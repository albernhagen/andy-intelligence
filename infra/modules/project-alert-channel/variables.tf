variable "project_id" {
  type        = string
  description = "GCP project of the prod service whose alerts are sent; everything here is created in it."

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a GCP project ID: 6 to 30 lowercase letters, digits or hyphens."
  }
}

variable "push_endpoint" {
  type        = string
  description = "The control plane's alert route, e.g. https://ai.andybernhagen.com/alerts/incidents."

  validation {
    condition     = can(regex("^https://[A-Za-z0-9.-]+(:[0-9]+)?/[^\\s]*$", var.push_endpoint))
    error_message = "push_endpoint must be an https:// URL with a path, e.g. https://ai.andybernhagen.com/alerts/incidents."
  }
}

variable "oidc_audience" {
  type        = string
  description = "Audience of the push's ID token; null uses push_endpoint, which is what the control plane checks."
  default     = null

  validation {
    condition     = var.oidc_audience == null || can(regex("^https://", var.oidc_audience))
    error_message = "oidc_audience must be an https:// URL, or null for push_endpoint."
  }
}

variable "name" {
  type        = string
  description = "Name of the topic and the push service account (the subscription is <name>-push). The account's email is the project's alert identity."
  default     = "ai-alerts-push"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,23}[a-z0-9]$", var.name))
    error_message = "name must be 6 to 25 lowercase letters, digits or hyphens, starting with a letter."
  }
}
