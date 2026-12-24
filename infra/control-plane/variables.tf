variable "project_id" {
  type    = string
  default = "andy-intelligence-512400"
}

variable "region" {
  type    = string
  default = "us-central1"
}

variable "github_owner" {
  type    = string
  default = "albernhagen"
}

variable "github_repo" {
  type    = string
  default = "andy-intelligence"
}

variable "custom_domain" {
  type        = string
  description = "Public host of the control plane (ADR-0044). Must match custom_domain in infra/dns."
  default     = "ai.andybernhagen.com"
}

variable "allowed_emails" {
  type        = list(string)
  description = "Google accounts allowed to use the UI/API/MCP. Never committed: set via gitignored terraform.tfvars locally or the TF_VAR_ALLOWED_EMAILS Actions secret."
  sensitive   = true
}

variable "alert_email" {
  type        = string
  description = "Email for usage alerts (M1.15: Usage alerts). Never committed: set via gitignored terraform.tfvars locally or the TF_VAR_ALERT_EMAIL Actions secret."
  sensitive   = true

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.alert_email))
    error_message = "alert_email must be an email address."
  }
}

variable "usage_alert_thresholds" {
  type = object({
    run_requests_per_5m       = optional(number, 3000)
    run_sent_bytes_per_hour   = optional(number, 1073741824) # 1 GiB
    firestore_reads_per_hour  = optional(number, 200000)     # AI-1039: busy hours reach 50-70k (~2 cents); 200k still catches a loop
    firestore_writes_per_hour = optional(number, 10000)      # applies to writes and to deletes
    log_bytes_per_hour        = optional(number, 524288000)  # 500 MiB
  })
  description = "Usage alert thresholds. Override one at a time, e.g. -var 'usage_alert_thresholds={run_requests_per_5m=0}'."
  default     = {}
}

variable "email_enabled" {
  type        = bool
  description = "Needs-you email (AI-77): sets EMAIL_FROM, EMAIL_TO and RESEND_API_KEY on the service. Turn on only after the resend-api-key secret has a version (runbook email-notifications.md)."
  default     = false

  validation {
    # nonsensitive on the booleans only: the addresses stay sensitive.
    condition     = !var.email_enabled || (nonsensitive(var.email_from != "") && nonsensitive(var.email_to != ""))
    error_message = "email_enabled needs email_from and email_to."
  }
}

variable "vapid_public_key" {
  type        = string
  description = "Phone notifications (AI-792): the VAPID public key, base64url. Set it only after the vapid-private-key secret has a version (runbook push-notifications.md); empty keeps push off. Public by design."
  default     = ""

  validation {
    condition     = var.vapid_public_key == "" || can(regex("^[A-Za-z0-9_-]{80,100}$", var.vapid_public_key))
    error_message = "vapid_public_key must be empty or the base64url public key web-push generate-vapid-keys prints."
  }
}

variable "email_from" {
  type        = string
  description = "Sender of Needs-you emails (AI-77), on the domain verified in Resend. Used only with email_enabled. Never committed: set via gitignored terraform.tfvars."
  default     = ""
  sensitive   = true
}

variable "email_to" {
  type        = string
  description = "Recipient of Needs-you emails (AI-77). Used only with email_enabled. Never committed: set via gitignored terraform.tfvars."
  default     = ""
  sensitive   = true

  validation {
    condition     = var.email_to == "" || can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.email_to))
    error_message = "email_to must be empty or an email address."
  }
}
