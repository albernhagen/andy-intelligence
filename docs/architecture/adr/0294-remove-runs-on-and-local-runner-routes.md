---
title: Remove the Runs on setting, Your computers and the local runner routes
status: accepted, amended by 0376 (local-run fields and lease check removed)
date: 2026-12-11
supersedes: 0089 (local executor), 0094 (local executor build choices), 0098 (runner Seatbelt), 0101 (runner network and lock), 0122 (local build and publish), 0135 (list runners over MCP), 0143 (revoke runners over MCP)
amends: 0278 (`set_setting` and `get_project_settings` lose `executor`)
---

# 0294 — Remove the Runs on setting, Your computers and the local runner routes

AI-767, epic AI-764 (Simplify the product around steering). The local runner let an agent task run on Andy's Mac instead of GitHub Actions. Nothing used it: agent tasks ran on Actions. Carrying it cost a second callback identity (per-run tokens), runner secrets, a claim and heartbeat protocol, a runner-away watchdog, a local push grant, a setting on every project and ticket, a settings page and three MCP tools, all kept tested and secured for no use. The work is split: this ADR removes everything the control plane exposes; AI-830 then deletes the local runner app and its store, which by then nothing calls.

## Decision Outcome

- **Runs on goes.** `Project.executor`, the ticket override, the project setting, the ticket executor route, MCP `set_executor` and the `executor` field of `set_setting` and `get_project_settings` are removed. Every dispatch and start goes to GitHub Actions.
- **Your computers goes.** The settings page and its tab are removed.
- **The runner routes and credentials go.** Listing, minting and revoking runners, the claim route, the run heartbeat, the runner-away watchdog route and per-run token authentication are removed. Run callbacks (`/runs/:runId/context`, `/runs/:runId/report`) and the GitHub token route accept only the Actions OIDC token. MCP `list_runners` and `revoke_runner` and the permissions `set_executor`, `mint_runner` and `revoke_runner` are removed.
- **Stored data still reads.** A project or ticket that still stores `executor: "local"` loads with the field dropped, and its tasks run on Actions. Run records keep their local-run fields and lease check so a stored in-flight local run ends.

## Consequences

- One place agent tasks run; one callback identity to secure.
- A runner secret or per-run token is accepted nowhere, so a leaked one is worthless.
- `apps/local-runner` and the runner store stay, unreferenced, until AI-830 deletes them.
- Running tasks on Andy's own computer again would start from a new design.
