# Runbook: turn on the preview-check task

AI-878 (ADR-0424). The scripts are merged; the profile entry and the workflow job are kept paths a build agent can't edit, so Andy adds them. Until then `executor-profile.mjs` refuses the `preview-check` step ("needs its own entry in the profile"), so no such task can run half set up.

Before: AI-876's identity is applied (`<service>-pr-check`, runbook `project-env.md`), and the repo has the `preview-check` environment limited to `main`. Set the `GCP_PREVIEW_CHECK_SA` variable last (step 3): it turns the reports on.

## 1. Profile entry

Add to `steps` in `platform/executor/profile.json`:

```json
"preview-check": {
  "$comment": "AI-878, ADR-0424: a headless browser on one PR preview. Bash only for the browser runner, in the sandbox, network to the preview host only; executor-profile.mjs refuses this entry if it is loosened (previewCheckProblems).",
  "allow": ["Read", "Glob", "Grep", "Bash(node /tmp/preview-check/preview-browser.mjs *)"],
  "deny": ["Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Read(//tmp/preview-check/token)"],
  "sandbox": {
    "enabled": true,
    "failIfUnavailable": true,
    "allowUnsandboxedCommands": false,
    "autoAllowBashIfSandboxed": false,
    "excludedCommands": [],
    "network": { "allowedDomains": ["${PREVIEW_HOST}"], "strictAllowlist": true, "allowManagedDomainsOnly": true },
    "filesystem": {
      "allowWrite": ["/tmp/preview-check/shots"],
      "allowRead": ["/etc/ssl/certs", "/etc/ssl/openssl.cnf", "/etc/ca-certificates", "/etc/alternatives"],
      "denyRead": ["~/.claude", "~/.ssh", "~/.config", "/home/runner/work/_temp", "/etc/claude-code"]
    }
  }
}
```

Also copy the build step's `sandbox.credentials` block (every model, GitHub and runner variable unset) into this entry's `sandbox`.

`scripts/executor-profile.test.mjs` ("the preview-check step") holds the same entry; keep them equal.

## 2. Workflow job (`claude-executor.yml`, then `template/.github/workflows/agent-run.yml`)

1. **Context job:** accept `step == "preview-check"` only with a `previewCheck` field (`url`, `service`, `pr`, `gitSha`; the run context's `previewCheck`, AI-879); run `node "$RUNNER_TEMP/platform/scripts/executor-preview-check.mjs" --target --url … --service … --pr …` and output its host as `preview_host`. `--service` comes from the caller repo's own variable (`GCP_PREVIEW_SERVICE`, else `GCP_DEV_PREVIEW_SERVICE`, as `preview.yml` picks it), never from the context, and the job stops when the context's `service` differs: the context's URL comes from a PR run's report, which the PR's branch can shape (R-AI-879). A matching service name isn't enough, since anyone can name a service that in their own GCP project: with the check's WIF identity, read that service's own URL from the project's Cloud Run (`gcloud run services describe <service> --region … --format='value(status.url)'`, which needs `run.services.get` on it) and stop unless the context's URL is exactly `https://pr-<n>---` plus that URL's host. Refuse `previewCheck` on any other step.
2. **Checkout** the PR head at `gitSha`, `persist-credentials: false` (read-only).
3. **Browser:** `mkdir -p /tmp/preview-check/shots`; copy `scripts/preview-browser.mjs` from the platform checkout there; install `playwright@1.65.2` in that folder and `npx playwright install --with-deps chromium` before the agent.
4. **Token:** in a job with `environment: preview-check` and `id-token: write`, authenticate with `google-github-actions/auth` (pinned SHA) as `GCP_PREVIEW_CHECK_SA`, `token_format: id_token`, `id_token_audience` the preview service's run.app URL; write it to `/tmp/preview-check/token` (mode 600).
5. **Profile:** `executor-profile.mjs --step preview-check --preview-host "$PREVIEW_HOST"`; the agent env sets `PREVIEW_ORIGIN=https://$PREVIEW_HOST`, `PREVIEW_ARTIFACTS_DIR=/tmp/preview-check/shots`, `PREVIEW_ID_TOKEN_FILE=/tmp/preview-check/token`. Action flags: `--allowedTools "Read,Glob,Grep,Bash(node /tmp/preview-check/preview-browser.mjs *)" --disallowedTools "Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Task"`. Agent step: 10 minutes (`PREVIEW_CHECK_CAP_MINUTES`).
6. **After the agent** (`if: always()`): run `executor-preview-check.mjs --collect --dir /tmp/preview-check/shots --out "$RUNNER_TEMP/preview-shots" --verdict <structured output>` with `PREVIEW_ID_TOKEN_FILE=/tmp/preview-check/token` set, so it can look for the exact token in the verdict (it fails if that file is gone); then delete the token in its own `if: always()` step; upload `$RUNNER_TEMP/preview-shots` with `actions/upload-artifact` (pinned SHA, 14-day retention); the report job sends the verdict to the control plane, which validates it with `previewCheckVerdictFor`.

## 3. Turn on the reports (AI-879)

Last, once steps 1 and 2 are merged: set the repo variable `GCP_PREVIEW_CHECK_SA`. From then on `preview.yml` reports each passing preview, and an agent PR's preview starts a check on its own. Without the variable nothing is reported, so a project never starts checks the executor can't run.

## 4. Check it

Run one task against a sample preview: the job log shows the target host, the agent's runner calls, `collected N screenshot(s)`, and the artifact holds the PNGs. A URL for another service or tag must stop the context job.
