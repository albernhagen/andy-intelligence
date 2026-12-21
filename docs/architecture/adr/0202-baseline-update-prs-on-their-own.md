---
title: Baseline update PRs open on their own after the source's main moves, and write workflows and agent settings
status: accepted (Andy, 2026-12-04: "Yes, auto PRs with workflows"; Andy merges kept paths), amended by 0231 (a newer update replaces the App's stale one), 0372 (one with no owner-review path merges on its own under Merge when green)
date: 2026-12-04
amends: 0142, 0192
---

# 0202 — Baseline update PRs on their own, workflows included

AI-520. Andy, 2026-12-04: every quality or automation improvement made here must also apply to every managed project, and automation is the default (ADR-0201).

## Context and Problem Statement

Most guardrails reach managed repos as workflow files (ADR-0038). ADR-0192 kept `.github/workflows/**` and `.claude/**` out of the App's update PR, and the PR opened only on a button press. So each change waited for Andy to run the baseline CLI per repo. On 2026-12-04 MEDI was behind with 7 drifted workflows (e2e, release-note, repeated problems and system review missing), none of them App-fixable. Settings rollout (ADR-0173) already requires `e2e` and `release-note` on managed repos, so a repo without those workflows can't merge. The App has held `workflows: write` since 2026-11-26 (ADR-0116).

## Considered Options

1. **The update PR writes workflows and `.claude/settings.json`, and the control plane opens it after each merge into the source's `main`.**
2. **Automatic PRs, workflows still left to the CLI.** Most guardrails would still wait on Andy.
3. **Keep it manual** (ADR-0192 as it is).

## Decision Outcome

Option 1.

| Topic        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Writes       | `planBaselinePr(..., { holdWorkflows: false })` for update PRs: managed workflows and agent settings are planned like any managed file. `BaselineProposal` allows only top-level `.github/workflows/*.yml` and `.claude/settings.json` there.                                                                                                                                                                                                                  |
| Trigger      | A signed webhook of a push to, or PR merged into, the source's default branch, after the settings rollout. No request input: contents still come only from the source's `main`, rendered from its manifest.                                                                                                                                                                                                                                                    |
| Caps         | Enabled projects only; at most 5 repos read a run, starting at a position picked from the source commit so every repo comes up within a few merges with no stored state, one at a time, stops starting repos after 20 s; a repo with any open `baseline/*` PR (an update, or its registration PR) is skipped with one list call, so a newer update waits until it's merged or closed; a repo that matches, or whose branch for this version exists, gets none. |
| Merge        | Unchanged: the App never merges. `.github/**` is a kept path (ADR-0124), and `**/.claude/settings.json` (the agent permission profile) joins the kept list here (`merge-paths.ts`, both CODEOWNERS), so every update PR waits for Andy in every repo. The control plane's `KEPT_PATHS` check enforces it; CODEOWNERS is a seed, so repos seeded earlier don't get the new line.                                                                                |
| Registration | Unchanged (ADR-0142): the first PR still leaves workflows out; the next source merge's update PR adds them.                                                                                                                                                                                                                                                                                                                                                    |
| App          | `APP_PERMISSIONS` asks for `workflows: write`, so a reconnect keeps it.                                                                                                                                                                                                                                                                                                                                                                                        |

### Consequences

- Good: a guardrail merged here reaches every managed repo as one PR to merge, with no CLI run.
- Bad: a bad commit on the source's `main` reaches every managed repo's CI. Mitigated: it passed this repo's checks and Andy's kept-path merge first, and each managed repo's PR waits for Andy's merge (R-AI-496).
- Bad: Andy merges one update PR per repo per baseline change. One open per repo keeps it to one at a time.
