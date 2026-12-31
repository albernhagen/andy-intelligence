---
version: 11
last_reviewed: 2026-12-21
reviewed_by: system security review
---

# Threat model — andy-intelligence

Living doc (ADR-0025). Update it with any trust-boundary, entry-point, credential or IAM change; the system security review (`platform/procedures/threat-model.md`) updates it weekly and at each milestone end.

**Milestone gate:** a milestone isn't done while a `high` or `critical` risk (below) is `open`, unless Andy marks it `accepted` with a reason (`R-AI-1466` on Manual: dismisses its finding with one, ADR-0735).

Severity: `critical` (exploitable now, big blast radius) · `high` (exploitable with modest effort, or big blast radius) · `medium` (needs an unlikely precondition) · `low` (defense in depth).

## Assets

| Asset                             | Where                                                                                                                                                  | Why it matters                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Tickets, runs, questions          | Firestore (default DB, `andy-intelligence-512400`); daily backups kept 7 days                                                                          | Only copy of work tracking (ADR-0017)                                                                                                           |
| Webhook records                   | Firestore `codeHostEvents` (normalized, no raw payload; TTL 30 days)                                                                                   | PR deliveries move tickets; later, Run completion                                                                                               |
| GCP project and billing           | `andy-intelligence-512400`                                                                                                                             | Cost abuse, data access                                                                                                                         |
| Repo `main` branch                | GitHub `albernhagen/andy-intelligence` (public)                                                                                                        | Push to `main` deploys to Cloud Run                                                                                                             |
| Claude subscription               | `CLAUDE_CODE_OAUTH_TOKEN` Actions secrets, Secret Manager (ADR-0212)                                                                                   | Quota theft; tied to Andy's account                                                                                                             |
| MCP OAuth grants                  | Firestore `oauthGrants` (SHA-256 hashes only; TTL-deleted)                                                                                             | Hashes can't be replayed; deleting them (and re-checking a few seconds later) revokes MCP access (ADR-0039, ADR-0158; R12)                      |
| GitHub App key and webhook secret | Secret Manager (`github-app-private-key`, `github-webhook-secret`), written by the API's setup flow; App IDs in Firestore `config/codeHost` (ADR-0043) | The key mints tokens with contents + pull requests write on every repo the App is installed on; the webhook secret lets anyone forge deliveries |
| Allow-list and alert emails       | `TF_VAR_ALLOWED_EMAILS`, `TF_VAR_ALERT_EMAIL` Actions secrets, gitignored tfvars                                                                       | Personal data in a public repo                                                                                                                  |
| DNS zone `andybernhagen.com`      | Cloudflare (Andy's account); records for the control plane in `infra/dns` (ADR-0044)                                                                   | Controls where `ai.andybernhagen.com` points, so who receives sign-ins, MCP tokens, webhooks and Actions OIDC tokens (R20)                      |
| Terraform state                   | GCS bucket in the project                                                                                                                              | Holds resource attributes                                                                                                                       |
| Alert ticket ledger               | Firestore `config/alertTickets-{projectId}` (server only)                                                                                              | Holds one open ticket per alert policy and the 5-a-day cap for alert tickets (AI-1347, [R-AI-1347](risks/R-AI-1347.md))                         |

## Area detail

Trust boundaries, entry points and credentials, moved by area (ADR-0046). PRs that change an area update its file; the weekly system review edits only this file and the risk files. The per-PR security review reads this file and the area files from the base branch.

Every other `.md` file in this folder, except `review-coverage.md` (the weekly review's record), is one area; its `# Threat model: <area>` heading names it (`ls docs/security/`). No list is kept here, so a PR adding an area adds only its file (AI-608). A new entry point, credential or IAM grant goes in its feature's own area file, never as a new row in a shared one such as `entry-points-and-credentials.md` or `ui-and-mcp.md`.

## Mitigations in place

- Public-repo secret hygiene: TruffleHog on every PR and push, GitHub push protection, gitignored tfvars/state (ADR-0015).
- Per-PR scans (CodeQL, dependency review, Trivy on `infra/` and the image, also before deploys: R-AI-495, actionlint; ADR-0030) and security-review agent. Docs-only PRs and Dependabot minor or patch bumps of manifests and lockfiles only skip the agents, passing with the reason (R-AI-394). A review that should run and doesn't fails its check; an App base-branch merge (merge queue, update from main) keeps a verdict only when the PR's diff is unchanged, else the agents review the merge (ADR-0140, ADR-0281, R-AI-346, R-AI-789). Agent PRs get both reviews: the App may start them on `agent/*` only (ADR-0141, R-AI-348).
- All actions pinned to commit SHAs; Dependabot (npm weekly; Actions, Terraform and Docker base images monthly; security updates unscheduled) with a 7-day cooldown; the root `Dockerfile` base image is pinned tag@digest and watched (AI-399); npm patches and stable minors merge through the queue by the merge mode (ADR-0735); the queue merges clean PRs (ADR-0223); Andy merges what judges a PR and three more kinds (ADR-0124, R23), refused in code by the gate and `merge_pr` (`KEPT_PATHS`); GitHub's code-owner review does not enforce it here (AI-380).
- Project baseline (ADR-0031, ADR-0038): declared in `platform/baseline/github/`; `check` shows drift.
- Go lint in managed repos' `check` (AI-829): golangci-lint is built with `go install` at a pinned version, its source verified by Go's checksum database, and run with the job's read-only token; only repos with `go.mod` get it (R-AI-829).
- Cloud Run caps, $25/month budget, usage alerts (ADR-0028, ADR-0029).
- Terraform applies only from Andy's machine (ADR-0011).
- GitHub App setup from the UI (ADR-0043): App credentials go from GitHub straight to Secret Manager; CI gets repo tokens only through the OIDC-checked endpoint.
- GitHub webhooks (ADR-0041): HMAC before any parse or store; normalized, capped records only.
- SPA: ticket text is untrusted (partly agent-written). All free text (AI-543): pinned `react-markdown` + `remark-gfm`, no `rehype-raw` (HTML shows as text), no image loads, only http(s)/mailto links (new tab, `noreferrer`, host shown; AI-29). ID token only to same-origin `/api/*`.

## Risks

One file per risk in [`risks/`](risks/), named by its id: `R<n>`, or `R-<KEY>` (`R-<KEY>-2` for a second) for a risk a ticket adds. Frontmatter: `id`, `severity`, `status` (`open`, `mitigated`, `accepted`, `closed`), `owner`. Body: a `**Risk:**` paragraph, then `**Mitigation / next step:**`. Never delete one: a closed risk keeps its file with `status: closed`.

- Register as a table: `pnpm risks` (open first, then closed). `pnpm test` fails on a malformed file or a reused id.
- Without a shell (read-only agents), Grep in `docs/security/risks/`: `^(severity|status):` lists every risk's severity and status (the file name is the id); `^status: open` lists the open ones; `^\*\*Risk:\*\*` gives each risk's text, one line each.
