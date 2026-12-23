# Threat model: Change records

Change records (AI-941, ADR-0507) store whether a merged improvement (an accepted config proposal's rules PR, a platform fix ticket's PR) helped: the signal it targets and its numbers before and after the merge. Risk: [R-AI-941](risks/R-AI-941.md). PRs that change this area update this file.

## Entry points

| Entry point                                                                                         | Who can reach it                                 | Authn/authz                                                                                                                                                                         | Notes                                                     |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `GET /api/projects/{id}/change-records`; `GET /api/projects/{id}/change-records/{recordId}`         | Allow-listed users (Firebase ID token on `/api`) | `/api/*` sign-in, the allow-list, the project-access rule on the path's (source) project, and a read check on each record's measured project; an unreadable record reads as unknown | Read-only; at most 20 records a list                      |
| MCP `list_config_changes` with `status: "measured"`; its `changeRecord` field by `id`; MCP `status` | `/mcp` with our access token                     | Same two checks: the source project is checked before the list is read; each record's measured project before it is returned                                                        | Read-only                                                 |
| GitHub webhook `POST /webhooks/github`, a `pull_request` `closed` event                             | GitHub (internet)                                | Webhook signature ([`review-pipeline.md`](review-pipeline.md))                                                                                                                      | Writes records; runs the verdict pass. See "Writes" below |

## Writes

- Only a PR that merged into its repo's default branch, not from a fork, creates records: one per source (record ids are `config-<changeId>` or `fix-<ticketId>`), so a redelivered event adds none. A rules PR records at most 10 accepted changes.
- Inputs are stored system data: accepted config changes of the same project, or a platform fix ticket's own `Platform signature:` and `Failed in project:` lines, validated against a fixed pattern and an existing project. Records hold counts, ids and slugs; no agent text.
- The verdict pass runs at most once an hour per instance, decides at most 5 records, one capped window read each (ADR-0191). One record that fails is logged and skipped. A window whose read hit its cap counts as too little data, so it ends as `not_enough_data` rather than a skewed verdict.
- Nothing reverts, files tickets or changes settings on a verdict.
