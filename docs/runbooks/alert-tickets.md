# Alert tickets — runbook (Andy)

Turn on alert tickets for one managed project (AI-1347, ADR-0657; feature: [`alert-tickets.md`](../features/alert-tickets.md)). Terraform module [`project-alert-channel`](../../infra/modules/project-alert-channel) (AI-1348) creates everything in the managed project's prod GCP project; andy-intelligence uses its push account on its own. Nothing here touches the control plane's GCP project.

| Term           | Meaning                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Alert identity | The service account the push signs as, `ai-alerts-push@<prod project>.iam.gserviceaccount.com`; the project setting `alertIdentity` |
| Push endpoint  | `https://ai.andybernhagen.com/alerts/incidents`; also the token's audience                                                          |

## 1. Create the channel

**Deploy kind `cloud-run`:** nothing extra. `project-env` calls the module for prod by default (`alert_push_endpoint`), and points the uptime and 5xx alerts at it next to the email. It is part of the prod root's apply (runbook [`project-env.md`](project-env.md)). A root applied before AI-1348 plans 7 adds and 2 in-place changes (the two prod alert policies gain the channel) once its module pin includes AI-1348. Read the identity from the module's output `alert_identity`.

**Deploy kind `none` (e.g. medi), with its own Terraform:** the project's own repo adds the module next to its alert policies, through a ticket in that project (an agent can do it; nothing in andy-intelligence changes the managed repo):

```hcl
module "alert_tickets" {
  source = "git::https://github.com/albernhagen/andy-intelligence.git//infra/modules/project-alert-channel?ref=<sha>"

  project_id    = var.prod_project_id
  push_endpoint = "https://ai.andybernhagen.com/alerts/incidents"
}
```

Then add `module.alert_tickets.notification_channel_id` to each alert policy's `notification_channels` whose incidents should open tickets (the 5xx alert at least), keeping the email channel. That project's apply plans 7 adds and 1 in-place change per policy. Output `service_account_email` is the alert identity. If a first apply fails because Google hasn't yet created the Pub/Sub or Monitoring service agent, apply again. The apply needs a login that can create service accounts and set IAM on a service account and a topic (project Owner does).

## 2. Check the alert identity

A project with a prod GCP project ID (`gcpProdProjectId`) uses `ai-alerts-push@<prod project>.iam.gserviceaccount.com` as its alert identity until its owner saves another one or turns it off (AI-1375). Check it in the project's Settings, Defaults, Alert identity: "In use: …" names the email the push must present, and it should match the module's output. "Off" or "None" means pushes are refused (403) and Pub/Sub drops each after a day of retries, so the channel is safe to create first. Turn off stops alert tickets and stays off; Use the default goes back. MCP `set_setting` `alertIdentity` does the same (an email, `"off"`, or null for the default). No route, MCP tool or Settings control writes `gcpProdProjectId` yet, so a project starts without one and shows "None": until it has one, paste the module's `service_account_email` output into Alert identity, or MCP `set_setting` `alertIdentity`. That is the only hand step left (AI-1359).

## 3. Check it

Lower the 5xx alert's threshold for a minute, or let a real incident fire. A bug ticket "Production alert: <policy>" appears in the project's Up next. A refused push shows in the API's logs as `alert push token rejected` (401) or `alert push from no project's alert identity` (403); in the managed project, the subscription's undelivered message count rises.
