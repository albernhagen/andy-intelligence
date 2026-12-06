# 2026-12-05 — AI-565: The control plane holds the Claude token and sets each repo's secrets

Why: the AI-552: One-click Add project design left one terminal step per project, `token <owner>/<name>`, plus one per repo on every rotation. Andy chose option B on 2026-12-05: the control plane holds the token.

What changed (ADR-0212: The control plane holds the agent token):

- Secret Manager `claude-code-oauth-token` (container in Terraform; Andy adds versions by hand).
- Job `POST /jobs/agent-token-sync`, every 30 minutes: writes `CLAUDE_CODE_OAUTH_TOKEN`, sealed, to each project repo and its `agent` environment when the repo lacks this version, a write failed or a secret went missing. Never the baseline source.
- Setup's reviewer-token and agent-environment steps read the secrets' names and drop the `token` command once the token is stored; a missing token or App permission links its runbook step (`github-app.md` §10, §11).
- Risk R-AI-565 and area file `docs/security/agent-token.md`.

Left for Andy: apply `infra/control-plane`, grant Secrets and Environments write, add the token.
