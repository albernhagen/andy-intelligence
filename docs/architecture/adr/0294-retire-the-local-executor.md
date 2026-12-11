---
title: Retire the local executor; every agent task runs on Actions
status: proposed (accepted when Andy merges AI-767's PR)
date: 2026-12-11
supersedes: 0089 (local executor), 0135 (list runners over MCP), 0143 (revoke runners over MCP)
amends: 0278 (the `executor` setting is gone from `set_setting`)
---

# 0294 — Retire the local executor; every agent task runs on Actions

AI-767. The local executor (ADR-0089) let a runner on Andy's Mac claim agent tasks for tickets set to run on `local`. Its live proof never happened, so no task ran there, yet it kept a second credential (runner secret and per-run tokens), four public entry points, a settings page, a project and ticket setting, three MCP tools and a second path through the dispatcher and run service.

## Decision Outcome

- **The control plane stops serving the runner.** Removed: `POST /runner/claim`, `/api/runners` (list, mint, revoke), `POST /runs/{id}/heartbeat`, the runner-away check, per-run tokens on the run callbacks and on `POST /github/token`, and the local claim path in the build and refine dispatchers and the run service.
- **The Runs on setting goes**, on projects and tickets: web (project Defaults, the ticket's How it runs), REST (`…/tickets/{id}/executor`), contracts (`executor` on `Project`, `ProjectSettings` and `TicketOverrides`) and MCP (`set_executor`, the `executor` setting). Settings → Your computers and MCP `list_runners` and `revoke_runner` go too.
- **Stored data stays readable.** A project or ticket stored with `executor` (`actions` or `local`) loads with the field dropped, and its agent tasks run on Actions. Nothing is rewritten. Stored runs keep `localRun`, and the lease check stays, so a local task in flight at the deploy still ends and flags Needs-you.
- **Left for AI-830:** `apps/local-runner` and the runner store stay in the repo, unreferenced, and are deleted there. This split keeps each PR under the 200-file publish cap.

## Consequences

- One executor path, one callback credential (the Actions OIDC token), four fewer public entry points. Risks R-AI-44, R-AI-294 and R-AI-351 close.
- Agent tasks can't run on Andy's Mac. Bringing that back starts from a new design.
