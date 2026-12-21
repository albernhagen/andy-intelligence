# Agent evals

The `agent-evals` check tests the agent configuration like code (ADR-0040, ADR-0086): it fails under 90% of cases passing or when a case's input tokens grow over 20%.

**How it works:** the GitHub Actions workflow `agent-evals.yml` runs on a PR that changes procedures, `AGENTS.md`/`CLAUDE.md` files, `.claude/` or `platform/evals/`. It runs each fixed case in `platform/evals/` once with live model calls, using the runner in `scripts/evals/` from the base commit, and compares input tokens with the baseline.

**How to use:** nothing to do: it runs on its own on such a PR. To run it by hand: Actions → Agent evals → Run workflow ([runbook](../runbooks/agent-evals.md)).
