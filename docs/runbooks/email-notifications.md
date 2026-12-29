# Needs-you email — runbook (Andy)

**Applies run in GitHub** once `pnpm apply-env` has run ([terraform-apply.md](terraform-apply.md), ADR-0658): put a changed value in your local `terraform.tfvars`, run `pnpm apply-env` again to copy it, and let it run the workflow, instead of the local `terraform apply` below for `infra/control-plane`.

Turns on email for the Needs-you inbox (AI-77: Email notifications for the inbox, ADR-0060). Until every step is done the control plane sends nothing: it logs `email not configured` once at start, and Settings → Notifications says email is not configured, with a link to this runbook (AI-476).

| Term             | Meaning                                                                                                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resend           | The email provider (resend.com) behind the `Notifier` port's email adapter (`apps/api/src/notifier-email.ts`)                                                                                        |
| `resend-api-key` | Secret Manager secret in `andy-intelligence-512400` holding the Resend API key. Terraform makes the empty container; you add the value                                                               |
| `email_from`     | Terraform variable: the sender, on the domain you verify in Resend, e.g. `andy-intelligence <notify@your-domain>`                                                                                    |
| `email_to`       | Terraform variable: where the emails go                                                                                                                                                              |
| `email_enabled`  | Terraform variable (bool, default `false`): sets the three env vars on the service. Needs both addresses. A plain bool because Terraform can't loop over values derived from the sensitive addresses |
| Caps             | 20 emails a UTC day, then one "more waiting" email, then none until the next day; items within 10 minutes share one email (ADR-0028)                                                                 |

Addresses and the key never go in the repo (it is public, ADR-0015): only in gitignored `terraform.tfvars`, Actions secrets and Secret Manager.

## 1. Resend account

1. Sign up at resend.com.
2. **Domains → Add domain**: a domain or subdomain you control (e.g. `mail.andybernhagen.com`). Add the DNS records Resend shows (SPF, DKIM; MX for bounces) in Cloudflare, then **Verify**. Wait until it shows Verified.
3. **API keys → Create**: permission **Sending access**, domain: the one above. Copy the key (`re_…`); Resend shows it once.

## 2. Apply this PR's Terraform (secret container)

After the AI-77 PR merges, with `email_enabled` unset (false):

```sh
cd infra/control-plane
terraform plan -out=email.tfplan
```

Expect from AI-77: **2 to add** (`google_secret_manager_secret.resend_api_key`, `google_secret_manager_secret_iam_member.runtime_reads_resend_api_key`), 0 to change, 0 to destroy. Any other line is drift from elsewhere (e.g. R26 in the threat model): read it before applying.

```sh
terraform apply email.tfplan
```

## 3. Add the key

Copy the key itself in Resend (it starts `re_`), then, without copying anything else, run this: the key goes from your clipboard straight to Secret Manager (not in shell history or a file). Copying these commands first would store the command text as the key.

```sh
pbpaste | gcloud secrets versions add resend-api-key --data-file=- --project=andy-intelligence-512400
pbcopy < /dev/null   # clear the clipboard
```

## 4. Addresses, then apply again

1. In `infra/control-plane/terraform.tfvars` (gitignored) set `email_enabled = true`, `email_from` and `email_to` (see `terraform.tfvars.example`).
2. Add the same three values as repository Actions secrets `TF_VAR_EMAIL_ENABLED` (`true`), `TF_VAR_EMAIL_FROM` and `TF_VAR_EMAIL_TO` (Settings → Secrets and variables → Actions), so CI's `terraform plan` matches.
3. Plan and apply:

```sh
terraform plan -out=email.tfplan   # expect 0 to add, 1 to change (google_cloud_run_v2_service.control_plane: env EMAIL_FROM, EMAIL_TO, RESEND_API_KEY), 0 to destroy
terraform apply email.tfplan
```

The new revision reads the key at start. Check the logs: no `email not configured` line after the revision starts.

## 5. Send a test

Settings → Notifications (`/settings/notifications`) → Needs-you email now shows "0 of 20 sent today" → **Send test email**. One email "andy-intelligence: test email" arrives; the count shows 1. It counts toward the day's 20.

If the row says **the Resend API key is invalid** (log line `email off: key invalid`): the secret holds something other than the bare key, such as pasted command text. Email stays off and the service runs (AI-479). Copy the key again in Resend, redo step 3, then redeploy as in "Leaked key" below so a new revision reads it.

The daily digest (AI-558) needs nothing more: Settings → Notifications shows its next send; **Send digest now** sends one at once. Logs: `jsonPayload.component="notify-digest"`.

If nothing arrives: Cloud Logging, `jsonPayload.component="notify-email"`. `email send failed` carries the provider's error name (e.g. a domain not verified).

## Turn it off

| Scope        | How                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One project  | Settings → Notifications → Needs-you email → untick the project, or MCP `set_setting` `emailNotifications` with `value: false`                                     |
| Daily digest | Settings → Notifications → untick "Daily digest", or MCP `set_setting` `dailyDigest` with `value: {"enabled": false}` (AI-558)                                     |
| Everything   | Set `email_enabled = false` in tfvars (and its Actions secret) and apply: 1 to change; the next revision sends nothing                                             |
| Leaked key   | Resend → API keys → revoke; create a new one; step 3 again, then redeploy (`terraform apply` with any change, or a new deploy) so a revision reads the new version |
