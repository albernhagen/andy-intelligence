# Alert tickets — runbook (Andy)

Hand steps to turn on alert tickets for one managed project (AI-1347, ADR-0657; feature: [`alert-tickets.md`](../features/alert-tickets.md)). Until AI-1346's later slices add these to `infra/`, they are done once per project with your own login. Nothing here touches the control plane's GCP project.

| Term           | Meaning                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------- |
| Alert identity | The service account email the push subscription signs as; the project setting `alertIdentity` |
| Push endpoint  | `https://ai.andybernhagen.com/alerts/incidents`; also the token's audience                    |

## 1. In the managed project's prod GCP project

1. Create a service account for the push, e.g. `alerts-push@<prod project>.iam.gserviceaccount.com`. It needs no roles of its own.
2. Let Pub/Sub sign tokens for it: grant `roles/iam.serviceAccountTokenCreator` on that account to `service-<project number>@gcp-sa-pubsub.iam.gserviceaccount.com`.
3. Create a topic, and a Pub/Sub notification channel on it for Cloud Monitoring; grant Monitoring's service agent `roles/pubsub.publisher` on the topic.
4. Create a push subscription on the topic: endpoint and audience both the push endpoint above, authentication with the account from step 1.
5. Add the notification channel to the alert policies whose incidents should open tickets (the 5xx alert at least).

## 2. In andy-intelligence

Set the project's alert identity to the account from step 1: MCP `set_setting` `alertIdentity`. Check with `get_project_settings`. Set it to null to stop alert tickets; pushes are then refused (403) and Pub/Sub retries them until its retention ends.

## 3. Check it

Trigger a test incident (lower a threshold for a minute, or send a test notification from the channel). A bug ticket "Production alert: <policy>" appears in the project's Up next. A refused push shows in the API's logs as `alert push token rejected` (401) or `alert push from no project's alert identity` (403).
