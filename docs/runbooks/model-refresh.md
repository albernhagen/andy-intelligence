# Weekly model refresh — runbook (Andy)

**Applies run in GitHub** once `pnpm apply-env` has run ([terraform-apply.md](terraform-apply.md), ADR-0658): put a changed value in your local `terraform.tfvars`, run `pnpm apply-env` again to copy it, and let it run the workflow, instead of the local `terraform apply` below for `infra/control-plane`.

One Terraform apply and one deploy after AI-766: Remove unused agent tools and providers merges (ADR-0273). It moves the weekly Claude model refresh onto its own scheduler job and removes what the model check and chat on the Claude subscription left in GCP.

| Term                   | Meaning                                                                                                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model refresh          | Once a week (Mondays 06:00 UTC) the control plane lists Anthropic's models with the Claude API key and moves each alias (opus, sonnet, haiku, fable) to its family's newest version (AI-477) |
| `model-refresh-weekly` | The Cloud Scheduler job that calls `POST /jobs/model-refresh` with an OIDC token for `model-refresh-scheduler`                                                                               |
| Removed                | Job `model-scout-weekly`, service account `scout-scheduler`, secret `claude-subscription-token` and the runtime's read on it                                                                 |

Until you apply, the old job's weekly call gets a 404 and changes nothing; aliases simply stay where they are. No data is lost.

## 1. Apply `infra/control-plane`

After the PR merges (its own deploy runs on the merge):

```sh
cd infra/control-plane
terraform plan -out=cp.tfplan
terraform apply cp.tfplan
```

Expect, in the plan:

- **Add:** `google_service_account.model_refresh_scheduler`, `google_cloud_scheduler_job.model_refresh`, and a new `google_secret_manager_secret_version.runtime_settings` (the env var `MODEL_REFRESH_INVOKER_EMAIL` replaces `MODEL_SCOUT_INVOKER_EMAIL`; memory back to 512Mi).
- **Destroy:** `google_cloud_scheduler_job.model_scout`, `google_service_account.scout_scheduler`, `google_secret_manager_secret.claude_subscription_token`, `google_secret_manager_secret_iam_member.runtime_reads_claude_subscription_token`, and the old runtime settings version.
- Nothing else. Anything outside this list: stop and ask before applying.

Destroying `claude-subscription-token` deletes the secret and every version in it, including any Claude subscription token you added by hand for chat (AI-461). Nothing else reads it: agent tasks use the separate `claude-code-oauth-token`. If you added one and no longer use it anywhere, revoke it in your Claude account settings after the apply.

## 2. Deploy

[Run Deploy](https://github.com/albernhagen/andy-intelligence/actions/workflows/deploy.yml) on `main`, so the service picks up the new runtime settings.

## 3. Check

Cloud Scheduler → `model-refresh-weekly` → **Force run**. Its last result should be `Success`; the response lists `models` with `outcome: "refreshed"` (or `skipped` with the reason, such as no Claude API key). Settings → Default models lists any alias it moved.
