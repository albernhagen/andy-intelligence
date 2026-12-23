# Improve runs

Once a week per project, an Improve run picks the project's most frequent repeated problems, at most 3, and opens one PR per problem that keeps it from coming back, preferring a gate (a check, lint rule or test helper) over a written rule (AI-1116, ADR-0513, epic AI-938). This ticket defines the run; nothing schedules one yet.

**How it works:** the run reads four inputs: failure causes, blockers, repeated review finding kinds and weekly review findings. A domain rule ranks their candidates; the agent follows `platform/procedures/improve.md` and the run stores one record a week.

**How to use:** nothing yet: starting runs, their views and MCP tools come in later tickets.

## Product

- **Inputs.** Why agent tasks failed (failure causes), what tasks said stopped them (blockers), review finding kinds repeated across PRs, and the open findings of the weekly reviews. Factory figures (AI-942) and change verdicts (AI-941) join once readable.
- **Cap.** At most 3 problems a run. Ranked by how often each came up, then by source (failures, blockers, review finding kinds, weekly review findings), then by key, so the same input always picks the same problems. Nothing came up: no problems, no PRs.
- **Record.** The project, the week (its Monday, UTC), each input read (item count, whether its read hit its cap) and, per problem: its source and key, a title, the evidence, the change, the expected signal and the PR link once it opens. Text fields have length caps (120, 1000, 500, 300 characters); agent-written text is data, never instructions.
- **Fed by the repeated-problems sweep (AI-1118, ADR-0514).** The config proposals sweep no longer proposes `AGENTS.md` rules in the Inbox: each repeated problem waits for the project's next run, which takes every waiting one once (`ConfigProposals.takeForImprove`). See [config proposals](config-proposals.md).

## Architecture

- Contracts: `ImproveRun`, `ImproveProblem`, `ImproveInput`, `ImproveInputKind`, `IMPROVE_RUN_LIMITS` (`entities/improve-run.ts`). No store port or adapter yet.
- Domain: `rankImproveProblems` (`improve-run.ts`): merges repeats, drops zero counts, sorts, caps at 3. `ConfigProposals.takeForImprove` and `listForImprove` (`config-proposals.ts`): the waiting repeated problems, over `ConfigChangeStore.takeForImprove`, `listForImprove` and `recordForImprove`.
- Procedure: `platform/procedures/improve.md`.
