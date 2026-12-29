# Phone notifications — runbook (Andy)

**Applies run in GitHub** once `pnpm apply-env` has run ([terraform-apply.md](terraform-apply.md), ADR-0658): put a changed value in your local `terraform.tfvars`, run `pnpm apply-env` again to copy it, and let it run the workflow, instead of the local `terraform apply` below for `infra/control-plane`.

Turns on phone notifications (Web Push, AI-792, ADR-0052). Until every step is done the control plane sends nothing: it logs `push not configured: Web Push is off` once at start, and Settings → Notifications says "Phone notifications are not set up yet" with a link here.

| Term                | Meaning                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| VAPID key pair      | The key pair that signs every push, so Apple's, Google's and Mozilla's push services know it comes from this app. Made once on your Mac |
| `vapid-private-key` | Secret Manager secret in `andy-intelligence-512400` holding the private key. Terraform makes the empty container; you add the value     |
| `vapid_public_key`  | Terraform variable: the public key. Empty (default) keeps push off. Public by design: every browser that subscribes gets it             |
| Caps                | Test push: 5 an hour per user; the sender: 60 pushes an hour per instance (ADR-0028)                                                    |

The private key never goes in the repo (it is public, ADR-0015), Terraform state or CI: only in Secret Manager.

## 1. Apply the secret container

After the AI-792 PR merges, with `vapid_public_key` unset:

```sh
cd infra/control-plane
terraform plan -out=push.tfplan
```

Expect from AI-792: **2 to add** (`google_secret_manager_secret.vapid_private_key`, `google_secret_manager_secret_iam_member.runtime_reads_vapid_private_key`), 0 to change, 0 to destroy. Any other line is drift from elsewhere: read it before applying.

```sh
terraform apply push.tfplan
```

## 2. Make the key pair and add the private key

```sh
npx -y web-push@4.0.0 generate-vapid-keys --json > /tmp/vapid.json
node -e 'process.stdout.write(require("/tmp/vapid.json").privateKey)' \
  | gcloud secrets versions add vapid-private-key --data-file=- --project=andy-intelligence-512400
node -e 'console.log(require("/tmp/vapid.json").publicKey)'   # the public key, for step 3
rm /tmp/vapid.json
```

The private key goes straight from the file to Secret Manager: not in shell history or the clipboard.

## 3. Public key, then apply again

1. In `infra/control-plane/terraform.tfvars` (gitignored) set `vapid_public_key = "<the public key>"`.
2. Add the same value as the repository **variable** (not secret) `TF_VAR_VAPID_PUBLIC_KEY` (GitHub → Settings → Secrets and variables → Actions → Variables), so CI's `terraform plan` matches.
3. Plan and apply:

```sh
terraform plan -out=push.tfplan   # expect 0 to add, 1 to change (google_secret_manager_secret_version.runtime_settings: env VAPID_PUBLIC_KEY, secret VAPID_PRIVATE_KEY), 0 to destroy
terraform apply push.tfplan
```

4. Terraform never changes what serves (ADR-0215): run the deploy (GitHub → Actions → Deploy → Run workflow on `main`) so the new revision gets both keys. Check the logs: no `push not configured` line after it starts.

## 4. Turn it on on the iPhone

1. In Safari open https://ai.andybernhagen.com, tap **Share → Add to Home Screen**, and open Andy Intelligence from the Home Screen (iOS sends pushes only to the installed app).
2. **Settings → Notifications → Turn on notifications**, then **Allow**.
3. A test notification arrives; tapping it opens Settings → Notifications. **Send test notification** sends another (5 an hour).

## Rotate or revoke the key

A new key pair ends every subscription (browsers bind one to the public key), so each device turns notifications on again afterwards.

1. Repeat step 2 (adds a new version) and step 3 with the new public key, then deploy.
2. Disable the old version: `gcloud secrets versions disable <old version> --secret=vapid-private-key --project=andy-intelligence-512400`.
3. On each device: Settings → Notifications → **Turn on notifications** again. Old subscriptions answer 404/410 on the next send and are deleted.

To turn push off: set `vapid_public_key = ""` (and the variable), apply, deploy.

## Troubleshooting

| Symptom                                      | Cause and fix                                                                                                                                                   |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "add the app to the Home Screen" on iPhone   | You're in a Safari tab. Open the app from the Home Screen                                                                                                       |
| "Notifications are blocked"                  | iPhone Settings → Notifications → Andy Intelligence → Allow Notifications                                                                                       |
| "Not delivered" after Send test notification | The push service refused it or the subscription ended: Turn off, then Turn on notifications. Logs: `jsonPayload.component="push-sender"` (host and status only) |
| Still "not set up yet" after the deploy      | A key is missing or empty in the revision: check step 3's apply and that the deploy ran after it                                                                |
