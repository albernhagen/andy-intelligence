# Improve runs

Once a week per project, an Improve run picks the project's most frequent repeated problems, at most 3, and opens one PR per problem that keeps it from coming back, preferring a gate (a check, lint rule or test helper) over a written rule (AI-1116, AI-1117, ADR-0513, ADR-0520, epic AI-938). The platform starts one Improve task per project each week; today the task proposes its fixes and the platform stores them, and opening their PRs waits on an executor change.

**How it works:** the run reads four inputs: failure causes, blockers, repeated review finding kinds and weekly review findings. A domain rule ranks their candidates; the agent follows `platform/procedures/improve.md` and the run stores one record a week.

**How to use:** nothing to press: the weekly review pass starts each project's task once a week. Views and MCP tools come in later tickets.

## Product

- **Inputs.** Why agent tasks failed (failure causes), what tasks said stopped them (blockers), review finding kinds repeated across PRs, and the open findings of the weekly reviews. Factory figures (AI-942) and change verdicts (AI-941) join once readable.
- **Cap.** At most 3 problems a run. Ranked by how often each came up, then by source (failures, blockers, review finding kinds, weekly review findings), then by key, so the same input always picks the same problems. Nothing came up: no problems, no PRs.
- **Record.** The project, the week (its Monday, UTC), each input read (item count, whether its read hit its cap) and, per problem: its source and key, a title, the evidence, the change, the expected signal and the PR link once it opens. Text fields have length caps (120, 1000, 500, 300 characters); agent-written text is data, never instructions.
- **Fed by the repeated-problems sweep (AI-1118, ADR-0514).** The config proposals sweep no longer proposes `AGENTS.md` rules in the Inbox: each repeated problem waits for the project's next run, which takes every waiting one once (`ConfigProposals.takeForImprove`). See [config proposals](config-proposals.md).

- **Weekly start (AI-1117).** On the weekly review pass (every 6 hours), each enabled project with no Improve record this week gets one task, at most 3 projects a pass. It counts toward the agent-tasks-at-once dial, the global cap and the spend caps, and runs on the subscription only.
- **Skips.** The dial, a cap, the spend gate, or a paused, disabled or repo-less project: nothing starts that week and the week is stored as skipped with the reason. If the week's starts can't be counted, nothing starts (fail closed) and the next pass tries again.
- **Result.** At most 3 fixes, each with its evidence, the change, the expected signal, its scope and the paths it changes. More than 3, or a result that fails its schema: the week is stored as failed and nothing is kept or opened. A task that fails stores the week as failed too.
- **Where fixes go.** A platform-wide fix goes to the andy-intelligence repo; a project-only fix to the project's repo. A fix that changes a kept path is marked so Andy merges it.

## Architecture

- Contracts: `ImproveRun` (with `outcome`, `reason`, `runId`), `ImproveProblem` (with `scope`, `repo`, `paths`, `keptPaths`), `ImproveOutput`, `ImproveInput`, `ImproveInputKind`, `IMPROVE_RUN_LIMITS` (`entities/improve-run.ts`); run step `improve`, routed in the Weekly reviews group. Port `ImproveRunStore` (`ports/improve-runs.ts`) with an in-memory fake and a shared contract suite; Firestore: `projects/{id}/improveRuns/{week}`, server-only.
- Domain: `rankImproveProblems` (`improve-run.ts`): merges repeats, drops zero counts, sorts, caps at 3. `ImproveService` (`improve-weekly.ts`): the pass (inputs from runs that ended in the last 7 days and open weekly review findings), the result check and the failed-task record. `RunService.requestImprove` applies the dial, caps, spend gate and the subscription-only rule. `ConfigProposals.takeForImprove` and `listForImprove` (`config-proposals.ts`): the waiting repeated problems, over `ConfigChangeStore.takeForImprove`, `listForImprove` and `recordForImprove`.
- API: the watchdog's weekly review pass route runs `ImproveService.pass` after the reviews; a task's report goes through `applyRun`.
- Procedure: `platform/procedures/improve.md` and `improve.schema.json`. The task is read-only on the executor (no edit there yet).
