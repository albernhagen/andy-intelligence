# Secrets check

A workflow job that names a gated environment waits until the control plane answers; only an approval lets the job read that environment's secrets (AI-1113, ADR-0596). It is how a PR that changes a workflow or a review script can still run its jobs without the Claude token.

**What it approves:** in environments `agent` and `review` only, a run on the default branch's own commit (`push`, `workflow_dispatch`, `schedule`), or a run for open same-repo PRs into the default branch that change no protected path. Protected paths are the files a gated job runs: workflows, CODEOWNERS, Claude Code settings and `.mcp.json`, local actions and review scripts (ADR-0608). Everything else is refused, including any read that fails or a file list GitHub cut short.

**Where you see it:** the run's page shows the answer and one line of why ("PR #12 changes files a job with secrets runs (.github/workflows/ci.yml)"). Cloud Logging: `jsonPayload.component="run-gate"`.

**How it works:** GitHub sends `deployment_protection_rule` to the App (`apps/api/src/github/run-gate.ts`); the rule (`packages/domain/src/run-gate.ts`) reads the run, each PR and a compare of the default branch with the run's commit, then posts approved or rejected to the run. Nothing is stored.

**How to use:** Andy grants the App once (runbook [`github-app.md`](../runbooks/github-app.md) §14). The review checks name the `review` environment (AI-1114). On a PR that changes a guarded file they skip the agent and pass as "Andy reviews this PR himself", or fail when a PR workflow job reads the token but names no environment (AI-1274). The token sync copies the token into `review` (AI-1268); the platform's setup lists the App as the rule on `agent` and `review` at each platform files merge (AI-1273), and the token sync deletes the repo secret once both are set up and every workflow names an environment (AI-1274, ADR-0611). CI's Terraform plan runs in a `plan` environment with the same rule, and the plan identity accepts only that environment (AI-1280, ADR-0622; hand steps: [`plan-environment.md`](../runbooks/plan-environment.md)).
