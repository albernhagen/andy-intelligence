---
title: The control plane holds the Claude token for managed repos and the App writes each repo's CLAUDE_CODE_OAUTH_TOKEN secrets
status: proposed
date: 2026-12-05
amends: 0051 (the repos' token now also sits on the control plane), 0096 (the agent environment's token is written by the App, not by Andy's `token` command), 0173 (two more App permissions)
---

# 0212 — The control plane holds the agent token

AI-565: The control plane holds the Claude token and sets each repo's secrets (epic AI-532). Andy chose option B on the AI-552: One-click Add project design, 2026-12-05.

## Context and Problem Statement

Every managed repo needs Andy's `claude setup-token` token twice: repo secret `CLAUDE_CODE_OAUTH_TOKEN` (review agents) and the same name on environment `agent`, deployment branches main only (agent runs, ADR-0096). Today Andy runs `npx … token <owner>/<name>` from his Mac for each new project and again for every repo when he rotates the token. It is the last terminal step of Add project once the App writes the baseline and the settings.

## Considered Options

| Option                                   | Consequences                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Keep the token on Andy's Mac          | Nothing new trusted. One command per project and per rotation stays.                                                                                              |
| **B. The control plane holds the token** | No terminal step. A new credential on an internet-facing service; one leak of the control plane exposes the token used by every project. Two new App permissions. |
| C. Move repos to a GitHub organization   | One organization secret shared with chosen repos. Moving every `albernhagen/*` repo; URLs and settings change.                                                    |

## Decision Outcome

Option B.

| Topic       | Decision                                                                                                                                                                                                                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Where       | Secret Manager `claude-code-oauth-token`. Terraform makes the container only; Andy adds versions from his Mac (runbook `github-app.md` §11). Separate from `claude-subscription-token` (chat, ADR-0185) so each is revoked alone.                                                                                                                |
| Who reads   | The runtime service account: Secret Accessor and Viewer on that one secret. A run reads the latest version's number (metadata) and reads the value only when some repo needs a write, once per run.                                                                                                                                              |
| What writes | Job `POST /jobs/agent-token-sync`, every 30 minutes from Cloud Scheduler (OIDC, own service account with no roles, ≤ 6 calls an hour per instance). Code host method `writeAgentToken`: the secret name and environment are fixed in code; the value is sealed with GitHub's public key for that target (libsodium sealed box) before it leaves. |
| Which repos | Every repo of a project, except the baseline source (andy-intelligence keeps Andy's own secrets, as it keeps its own settings, ADR-0173). At most 25 repos a run, longest-unwritten first.                                                                                                                                                       |
| When        | A repo is written when its record names an older version (once per repo per token change), when its last write failed (retried at most hourly), or when a secret went missing although it was written (at most hourly). The environment secret is skipped while the repo has no `agent` environment.                                             |
| Ledger      | Firestore `config/agentTokenSync`: the token's state (stored, not stored, unreadable), the version, and per repo the version written, when, and the problem (`secrets_permission`, `environments_permission`, `error`). Never the token.                                                                                                         |
| Setup page  | Reads the ledger and the two secrets' names (`GET …/secrets/CLAUDE_CODE_OAUTH_TOKEN`, metadata only). Once the token is stored, the reviewer-token and agent-environment steps show no command; a missing token or permission names it and links its runbook step.                                                                               |
| Permissions | The App gains **Secrets: Read and write** and **Environments: Read and write**; Andy grants them by hand (runbook `github-app.md` §10). Creating the `agent` environment itself stays with Administration (AI-563/AI-564).                                                                                                                       |
| Never       | The token is never logged, returned by an API or MCP tool, shown in the web app, stored outside Secret Manager, or written to any other secret name.                                                                                                                                                                                             |

### Consequences

- Add project loses its `token` step once Andy stores the token; rotation is one `gcloud secrets versions add`, picked up by every repo within 30 minutes.
- New risk R-AI-565: the control plane now holds a credential that spends Andy's subscription for every project. Blast radius is the same token Actions already hold in each repo; what is new is one place to steal it from.
- `token` stays in the baseline CLI for the source repo and for a control plane without the sync configured.
- Cost: Cloud Scheduler's second job (three are free per billing account); about 50 Secret Manager metadata reads a day; GitHub API calls stay well under the App's hourly limit (≤ 3 reads and 4 writes per repo per run, writes only when needed).
