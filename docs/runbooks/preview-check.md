# Runbook: turn on the preview-check task

AI-878 (ADR-0424), built in AI-1144. The profile entry (`platform/executor/profile.json` step `preview-check`), the `preview` job in `claude-executor.yml` and the check identity in `infra/modules/project-env` are merged. What is left needs Andy: cloud, GitHub settings and a secret. Do it per managed project with previews (`preview_enabled = true`). Prefix: `GCP_DEV_` for a `dev-and-prod` project (previews live in dev), else `GCP_`.

## 1. Apply the identity

Apply the project's root (runbook `project-env.md`). For the environment with previews the plan adds 3 (`<service>-pr-check`, its federation grant, `run.invoker` on `<service>-preview`) and changes the provider in place (attribute `preview_check`). Anything else is drift: stop.

## 2. Create the GitHub environment `preview-check`

Repo → Settings → Environments → New environment → `preview-check`. Deployment branches and tags: Selected branches → add `main`. No reviewers (a check runs unattended). The identity only trusts this environment, from `agent-run.yml` on `main`.

The secrets check (the App's protection rule, `secrets-check.md`) guards it as it does `agent` (AI-1311). Nothing to tick: the next platform files merge adds it on a managed repo, and `pnpm claude-token` on this one. Rules you add here yourself stay. Check: Deployment protection rules lists `andy-intelligence-control`.

## 3. Give it the model credential

If the repo keeps `CLAUDE_CODE_OAUTH_TOKEN` in the `agent` environment rather than as a repo secret, add the same secret to `preview-check`. `ANTHROPIC_API_KEY` (pay-per-use runs only) lives only in environments (AI-1297): add it here too. The `preview` job reads each from its own environment; without it the task fails at its first step naming the secret and environment.

## 4. Set the repo variables, `PREVIEW_CHECK_SA` last

Repo → Settings → Secrets and variables → Actions → Variables, with the prefix, from the root's output `repo_variables`:

| Variable                      | From                                    |
| ----------------------------- | --------------------------------------- |
| `<prefix>PREVIEW_SERVICE_URL` | `preview_service_url` (the run.app URL) |
| `<prefix>PREVIEW_CHECK_SA`    | `preview_check_email` — last            |

`PREVIEW_CHECK_SA` turns it on: from then on `preview.yml` reports each passing preview, and an agent PR's preview starts a check. Without it nothing is reported, so a project never starts checks it can't run.

## 5. Check it

The next agent-built PR on the project: its `Preview` run reports the URL; an `agent-run.yml` run with job `preview` shows `Preview check of pr-<n>---…`, the runner calls, `collected N screenshot(s)`, a `preview-shots` artifact, and the PR description gets its "Preview check" table. The `context` job stops on a URL for another service or tag.

## 6. Open agent PRs as draft (AI-881)

Nothing to do: since AI-1171, the build's publish step sets `PREVIEWS` itself once the repo has `<prefix>PREVIEW_SERVICE` and `<prefix>PREVIEW_CHECK_SA`. The build's PR then opens as draft, and the control plane marks it ready when its preview check passes. A change to docs, `infra/` or Markdown only gets no preview, so its PR opens ready.

## What the job does (reference)

- **context:** accepts `previewCheck` (`url`, `service`, `pr`, `gitSha`) only on step `preview-check` (no branch, at most 40 turns). Reads the repo's own `PREVIEW_SERVICE`, `PREVIEW_SERVICE_URL`, `PREVIEW_CHECK_SA` and `WIF_PROVIDER` (with the prefix) and stops unless the context's service is that service and its URL is exactly `https://pr-<n>---<host of PREVIEW_SERVICE_URL>`. The URL comes from a PR run's report, which the PR's branch can shape (R-AI-879); the repo variable comes from Terraform, so a same-named service in another GCP project can't pass.
- **preview** (environment `preview-check`, `id-token: write`; the `agent` job doesn't run): checks out the PR head read-only, checks the target again with `executor-preview-check.mjs --service-url`, installs the profile with `--preview-host`, the sandbox and Playwright `1.65.2` with Chromium in `/tmp/preview-check`, mints the ID token (audience: the preview service URL) into `/tmp/preview-check/token` (mode 600), runs the agent for at most 10 minutes (`PREVIEW_CHECK_CAP_MINUTES`) with Read, Glob, Grep and the browser runner only, collects the screenshots the verdict names (and fails the run if the verdict holds the token), deletes the token, uploads `preview-shots` (14 days).
- **report:** posts the `preview` job's report as for any task.
