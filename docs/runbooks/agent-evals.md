# Runbook — agent evals

The `agent-evals` check (AI-6: M1.17: Agent evals v1, ADR-0040, ADR-0086) tested the agent configuration like code. **AI-945 (ADR-0470) retired its workflow, `.github/workflows/agent-evals.yml`:** the control plane's `task-evals` check gates agent tool changes now (§8). Still here: action `platform/actions/agent-evals`, runner `scripts/evals/`, cases `platform/evals/`, run on a stub model by `sandbox-self-test` and locally (§5). The `agent-evals` rows and the dispatch commands below describe the retired workflow.

## 1. What runs when

| Event                                                                                                                                | Job                 | What happens                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| PR changes `platform/procedures/**`, any `AGENTS.md`/`CLAUDE.md`, `template/AGENTS.md.template`, `.claude/**` or `platform/evals/**` | `agent-evals`       | Every case once, live model calls, runner from the base commit. Fails below 90% passing or on a case's input tokens +20% over baseline |
| PR changes nothing above                                                                                                             | `agent-evals`       | Passes without running                                                                                                                 |
| Fork PR changing the paths above                                                                                                     | `agent-evals`       | Fails: forks get no credential. Push the branch to this repo                                                                           |
| PR changes the runner (`scripts/evals/**`, the action, the workflows) or the paths above                                             | `sandbox-self-test` | The PR's runner on a stub model (no credential): the suite must pass, and `platform/evals/selftest/` must go red                       |
| Manual dispatch (Actions → Agent evals → Run workflow)                                                                               | `agent-evals`       | Runs always, with the chosen source, cases and procedure override                                                                      |

**Caps** (`scripts/evals/config.mjs`, ADR-0028): at most 10 cases per run (more is refused), 15 turns, $1 (`--max-budget-usd`) and 10 minutes per case, 45 minutes per job, one run per PR at a time. Subscription: when a case reports a 5-hour or weekly window at 80% (the dispatcher's quota reserve), the rest are skipped and the check passes as `skipped`, unless a case that ran failed. A run with no quota reading at all raises a workflow warning (the reserve couldn't apply). An empty suite fails.

**Reading the summary:** the job summary has one row per case: result, failed checks, input tokens of the first model request, baseline. It never shows the agent's text. To see what an agent said, run the case locally (§5).

## 2. Model source and how to switch it

| Source                   | Credential                                        | Set by                                                                     |
| ------------------------ | ------------------------------------------------- | -------------------------------------------------------------------------- |
| `subscription` (default) | `CLAUDE_CODE_OAUTH_TOKEN` (the reviewers' secret) | Nothing to do                                                              |
| `api-key`                | `AGENT_EVALS_ANTHROPIC_API_KEY`                   | Repo variable `AGENT_EVALS_SOURCE=api-key`, or the dispatch input `source` |
| `stub`                   | none (scripted model)                             | Only the plumbing job; `agent-evals` refuses it (it would pass every case) |

Only the selected source's secret reaches the runner; Claude Code gets a narrowed env (PATH, locale, that credential). The runner has no dependencies: nothing is downloaded but the pinned Claude Code CLI. The summary heading names the source. Switch back by deleting the variable (or setting it to `subscription`).

## 3. Setting up the API-key path (Andy, by hand)

Inert until done; selecting `api-key` before then fails with "needs the AGENT_EVALS_ANTHROPIC_API_KEY repo secret".

1. Claude Console → a workspace just for evals → **Limits**: set a monthly spend limit (the hard cap; e.g. $20). A run spends at most 10 × $1.
2. Create an API key in that workspace.
3. GitHub → repo Settings → Secrets and variables → Actions → New repository secret `AGENT_EVALS_ANTHROPIC_API_KEY`.
4. To use it: Variables → `AGENT_EVALS_SOURCE` = `api-key`; or pick `api-key` on a dispatch.

## 4. Add or change a case

1. Put the input under `platform/evals/inputs/` (a diff; optional discussion; optional files the agent may read).
2. Add `platform/evals/cases/<id>.json` (file name = `id`):

```json
{
  "id": "adversarial-planted-off-by-one",
  "agent": "adversarial-review",
  "source": "PR #22: where the case came from",
  "inputs": { "diff": "inputs/pr-22-off-by-one.diff" },
  "files": { "packages/domain/src/paging.ts": "inputs/paging.ts" },
  "expect": [
    { "check": "finding", "severity": ["blocker"], "file": "paging.ts", "mentions": ["off-by-one"] }
  ],
  "stubOutput": { "summary": "…", "findings": [{ "severity": "blocker", "…": "…" }] }
}
```

- `agent`: `adversarial-review` or `security-review` (v1).
- Checks: `finding` (at least one with that severity, optionally in a file ending `file`, mentioning any of `mentions`), `no-finding` (none of that severity), `max-findings` (at most `max`). Output always must match the agent's schema.
- `stubOutput`: what the stub model answers, so the plumbing job passes. It must satisfy `expect`.
- Every escaped bug or reverted agent PR should add a case (ADR-0040). Keep within the 10-case cap.

3. Record its baseline (§6) after the first live run.

## 5. Run it

The dispatch workflow is retired (AI-945); run it locally.

Locally, with your own Claude Code sign-in (no secret; your `~/.claude` memory loads too, so token counts don't compare with CI):

```bash
node scripts/evals/run.mjs --source local --cases adversarial-planted-off-by-one
```

`--source stub` runs the plumbing locally; `--dir platform/evals/selftest --expect fail` the self-test.

**First live run after merge: check these, then record the result in the build log.** Neither has been seen on a live run yet.

| Check        | Pass                                                                                                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quota scale  | The summary's "Quota: highest reading N%" roughly matches Claude's usage page. "No quota reading" means the reserve can't work: fix the parsing before relying on it. Over 200% fails the case: `utilization` isn't 0-1 |
| Token metric | Every case shows input tokens, thousands not tens (system prompt, `AGENTS.md`, procedure and inputs)                                                                                                                    |
| Weakened run | The second command above fails                                                                                                                                                                                          |

## 6. Token baselines

`platform/evals/cases/baselines.json` holds `"live": { "<case id>": <tokens> }`: input tokens of the case's first model request. A case without one is listed in the summary with its measured value, not failed. Change a baseline deliberately in a PR (it's a protected path: Andy reviews it); a Claude Code version bump (`scripts/sandbox-lab/Dockerfile`) can move them all.

## 7. Schemas the runner checks

`scripts/evals/schema-check.mjs` checks output against a JSON Schema subset (`type`, `properties`, `required`, `items`, `enum`, `description`). A schema using anything else is refused before any case runs: extend the checker (and its tests) first.

## 8. Task evals (AI-700, ADR-0245)

Task evals replay past tickets as real agent tasks (build, refine, fix; AI-1136: and past PR diffs through the adversarial and security reviews) through the control plane and the executor, not this check. Feature: [task-evals.md](../features/task-evals.md).

- **Start:** Settings → Default models → Task evals → **Start eval run**, or MCP `start_task_evals` (owner only); the panel and `task_evals` show the results. One run at a time, at most 9 cases, all started at once within the agent-task caps (AI-1154).
- **Try a procedure change before it merges (AI-883, ADR-0389):** push the change to a branch of this repo (no fork), type the branch name next to **Start eval run** (MCP: `start_task_evals` with `branch`). Each case reads its step's procedure and result schema at the branch tip; the cases come from main. The run shows `on branch <name>` and is compared with main's newest run.
- **Compare models and effort (AI-1193):** MCP `start_task_evals` with `configurations`, two to four named ones, each with a `model` and optional `effort` per step (`build`, `refine`, `fix`, `review`; a step left out runs on its project's route). Every chosen case runs once under each, at most 10 tasks: with no `cases` named it takes the first cases that fit (AI-1136). `task_evals` shows each configuration's pass rate, cost per passed case and time in the run's `comparison` once it ends.
- **A harness PR starts its own run (AI-884, ADR-0401):** nothing to do. A ready (non-draft) PR of this repo into main that changes `platform/procedures/build.md`, `refine.md`, `fix.md`, `adversarial-review.md`, `security-review.md` or their `.schema.json` (AI-1154, ADR-0482, ADR-0571: the only files a run reads from the PR) starts a run on its head, of only the cases that read what it changed, when it opens, reopens, turns ready or gets a push. A push during a run waits; one more run starts on the newest head when that run ends. A PR starts at most 3 runs in 24 hours. The panel shows `on PR #<n>`. Only the step procedure and result schema come from the head, as in a branch run.
- **Money:** none. Each case runs on its project's route for its step and is refused if that route bills per use or isn't Claude Code. It uses subscription quota; before each case starts the 80% reserve is checked; there the cases not started are skipped.
- **What a case task does:** the executor checks out the case's `baseSha`, installs, runs the agent in the build sandbox with the step's own limits and the project's checks (or the case's `checks`), and reports; it pushes nothing and opens no PR.
- **Add a case:** a PR adding `platform/evals/tasks/<id>.json` (`TaskEvalCase` in `packages/contracts/src/entities/task-evals.ts`): `id` (the file name), `step`, `project` (key), `why`, `baseSha` (for build and refine, a commit on the project's default branch history; for fix, the red PR head), `knownGoodSha`, `ticket` (key, title, body, acceptance criteria, size), `hiddenTests` (paths at `knownGoodSha`; only tests that use functions that existed at `baseSha`, or another correct design fails typecheck), optional `checks` (build and fix: check commands that replace the project's for the agent and the graders, scoped to what the case changes; check they pass at `knownGoodSha` under a `safe.bareRepository = explicit` git config, as the sandbox has; AI-1154), and for a fix `fix` (PR number, branch, failed checks with the end of their logs). A review case (AI-1136) has `step: "review"`, `baseSha` = `knownGoodSha` = a commit on main, and `review`: `agent` (`adversarial-review` or `security-review`), `diff` (the PR diff, at most 20,000 characters; new files in full) and `expect` (`finding`, `no-finding` or `max-findings` with optional `severity`, `file`, `mentions`, `max`); no `checks` or `hiddenTests`. Keep the ticket title neutral: the prompt shows it. Public commits only, no secrets. Replace a case only by a PR that says why.
- **The set (AI-702, AI-1136):** nine cases. Four reviews (AI-1136, ported from `platform/evals/cases/`): adversarial planted off-by-one (blocker on `page-of.ts`), adversarial clean diff (no blocker, at most 5 findings), security planted `roles/owner` (critical or high on `main.tf`), security clean diff (no critical or high). Five AI cases: builds AI-788, AI-679 and AI-787 (hidden tests from the AI-788 and AI-679 merges; AI-787's were dropped because they call functions only its fix added), refine AI-773 (graded against the one criterion the ticket body supports: create the missing dir and install), and fix AI-692 (a glossary lint failure a merge from main brought in; its log holds only the eslint output). Each is the only case for its step, so neither can be removed (AI-1125). No case is a past build failure yet: no AI agent build that failed was later fixed by hand in files an agent may edit. A MEDI thread may add MEDI-12 in place of one build.
- **Grades (AI-701, ADR-0282):** a review case is graded by the control plane on its findings against its `expect` (AI-1136); build and fix run the project's checks (or the case's `checks`; all four build and fix cases name the contracts, domain and api typecheck plus eslint and vitest on contracts and domain, about 1.5 minutes) with `hiddenTests` copied in from `knownGoodSha`; build criteria are the ticket's acceptance criteria, refine criteria are the case's `expect.acceptanceCriteria` (required for a refine case), judged by the first Claude Code subscription route in the project's `cheap` tier. No such route: the case fails with "No judge"; add one under Settings → Default models. The verdict compares with the newest finished main run on the same models and effort levels (AI-882, ADR-0327): a run on main's platform commit, or a passed PR run whose PR merged.
- **On a model alias move (AI-703, ADR-0284):** the weekly refresh starts one run as the system, all cases, same limits. The new version's row on Settings → Default models (and its `eval` in MCP `get_model_catalog`) shows it beside the last run from before the move; nothing waits for you (ADR-0642). No run started (one in flight, no usable case, the reserve): the row says why; start one by hand.
- **Weekly on main (AI-1163):** the Monday refresh and each hourly repair pass ask for it; it starts once a week after the last weekly run, waits out the quota reserve and runs in flight, and records a skipped week when main changed nothing that reaches the agents. A drop files a flagged "Fix eval score" ticket in project AI: read its cases and commits, then press Start fix build or cancel it. Logs: `component: weekly-eval`.
- **A case failed to start:** its `reason` says why (no such project, builds off, a paid route, the dial or global cap full, a bad case file); fix that and start a new run.
