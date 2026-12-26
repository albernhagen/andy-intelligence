# Secrets check

A workflow job that names a gated environment waits until the control plane answers; only an approval lets the job read that environment's secrets (AI-1113, ADR-0596). It is how a PR that changes a workflow or a review script can still run its jobs without the Claude token.

**What it approves:** in environments `agent` and `review` only, a run on the default branch's own commit (`push`, `workflow_dispatch`, `schedule`), or a run for open same-repo PRs into the default branch that change no protected path. Protected paths are the default branch's CODEOWNERS plus `.github/**` and `**/CODEOWNERS`. Everything else is refused, including any read that fails or a file list GitHub cut short.

**Where you see it:** the run's page shows the answer and one line of why ("PR #12 changes protected paths (.github/workflows/ci.yml)"). Cloud Logging: `jsonPayload.component="run-gate"`.

**How it works:** GitHub sends `deployment_protection_rule` to the App (`apps/api/src/github/run-gate.ts`); the rule (`packages/domain/src/run-gate.ts`) reads the run, each PR and a compare of the default branch with the run's commit, then posts approved or rejected to the run. Nothing is stored.

**How to use:** Andy grants the App once (runbook [`github-app.md`](../runbooks/github-app.md) §14). Environments start listing the App as their protection rule with AI-1114; until then nothing waits on it.
