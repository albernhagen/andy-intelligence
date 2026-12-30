# Module `project-alert-channel`

Sends a managed project's production alerts to Andy Intelligence, where each one opens a bug ticket (AI-1348; route and ticket rules: AI-1347, ADR-0657, [`alert-tickets.md`](../../../docs/features/alert-tickets.md)). `project-env` calls it for prod by default (`alert_push_endpoint`); a project without `project-env` (deploy kind `none`) calls it from its own Terraform ([runbook](../../../docs/runbooks/alert-tickets.md)).

| Resource                                     | Detail                                                                                                     |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Pub/Sub API                                  | Enabled, never disabled on destroy                                                                         |
| Service account `<name>` (`ai-alerts-push`)  | No roles. Its email is the project's alert identity: the control plane accepts pushes from that email only |
| Topic `<name>`                               | Messages kept 1 day                                                                                        |
| Notification channel (type `pubsub`)         | On the topic. Output `notification_channel_id`: add it to the alert policies that should open tickets      |
| Push subscription `<name>-push`              | To `push_endpoint`, ID token for the account, audience `oidc_audience` (default: `push_endpoint`)          |
| `roles/pubsub.publisher` on the topic        | Monitoring's notification service agent only                                                               |
| `roles/iam.serviceAccountTokenCreator` on SA | Pub/Sub's service agent only, so it can sign the push's token                                              |

No project-level roles. Cost cap (ADR-0028, fixed): retries back off from 10s to 10 min and a message is dropped after 1 day; incidents are a few KB each, far inside Pub/Sub's free 10 GiB a month, so it costs nothing in practice. `push_endpoint` must be `https://`.

## Tests

Plan-only, mocked provider, no credentials; CI runs them with the other modules:

```bash
terraform -chdir=infra/modules/project-alert-channel init -backend=false && terraform -chdir=infra/modules/project-alert-channel test
```
