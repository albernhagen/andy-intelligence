# Agent evals

**Retired as a PR check (AI-945, ADR-0470):** the `task-evals` check ([task evals](task-evals.md)) gates agent tool changes instead; `agent-evals.yml` is gone. What stays: the runner and the review-agent cases, run on a stub model as steps of `sandbox-self-test` (plumbing only), and locally (runbook §5).

The `agent-evals` check tested the agent configuration like code (ADR-0040, ADR-0086): it failed under 90% of cases passing or when a case's input tokens grew over 20%.

**How it works:** retired. Before AI-945, the GitHub Actions workflow `agent-evals.yml` ran on a PR that changes procedures, `AGENTS.md`/`CLAUDE.md` files, `.claude/` or `platform/evals/`. It ran each fixed case in `platform/evals/` once with live model calls, using the runner in `scripts/evals/` from the base commit, and compared input tokens with the baseline.

**How to use:** run it locally ([runbook](../runbooks/agent-evals.md) §5).
