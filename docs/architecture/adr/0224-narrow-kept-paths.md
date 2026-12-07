---
title: Kept paths keep only what judges or merges a PR; unlisted executor steps run read-only
status: proposed (Andy chose option A of the AI-616 spike on 2026-12-07; accepted when he merges its PR)
date: 2026-12-07
amends: 0124 (the kept kinds' paths), 0054 (the executor's step list)
---

# 0224 — Kept paths keep only what judges or merges a PR; unlisted executor steps run read-only

AI-619, from the AI-616 spike (153 PRs merged Nov 30 to Dec 7). 59 of them (39%) touched a kept path and waited for Andy's hand merge, a quarter of them 8 to 10 hours. `platform/procedures/**` and `platform/baseline/**` were kept whole, but most of those files neither judge nor merge a PR: product-step prompts (refine, plan, build, ideate, reviews of milestones and systems) and the baseline's engine code. The managed-parity rule sends most platform PRs there.

## Decision

- **Procedures:** kept are only those that judge or merge a PR: `coordinate.md` (already under "who merges"), `adversarial-review*`, `security-review*`, `threat-model.md`, `ship-pr.md`, `verify*`. Every other procedure and schema is not kept.
- **Baseline:** kept are `platform/baseline/github/**` (rulesets, repo settings), `manifest.json` and `parity.json` (which files managed repos get, and which checks must match). The engine code (`*.mjs`, `*.d.mts`), its tests and `catch-up.json` are not kept.
- **Where:** `KEPT_PATHS` (`packages/domain/src/merge-paths.ts`), `.github/CODEOWNERS` and the seed `template/.github/CODEOWNERS`; `merge-paths.test.ts` keeps all three equal.
- **Executor steps:** `claude-executor.yml` names only the write steps (`build`, `sync`, `fix`). Every other step whose name passes the context check (`^[a-z][a-z-]{0,31}$`) runs read-only (Read, Glob, Grep), instead of being refused. `scripts/executor-profile.mjs` gives a step with no entry the profile's `unlistedStep` rules (the same as `refine`); a write step with no rules, or a bad name, is still refused. A step with no procedure file fails when the procedure loads. So a new read-only procedure needs no workflow edit, which would be a kept path.
- **Unchanged:** every other kept kind (`.github/**`, `platform/actions/**`, `platform/evals/**`, review scripts, `merge-*`, `gate*`, `infra/**`, agent rules), `HIGH_RISK_PATHS`, and the gate's `PROTECTED_GLOBS` (`platform/**` there still sends build agents' PRs to Andy).
- **Managed projects:** new projects get the narrowed seed CODEOWNERS. Existing ones keep their wider copy: the released paths exist only in this repo, so no catch-up is needed.

## Considered options

| Option                                                    | Kept share (Nov 30 to Dec 7) | Cost                                      |
| --------------------------------------------------------- | ---------------------------- | ----------------------------------------- |
| **A: narrow procedures and baseline (chosen)**            | 39% → about 29%              | One kept PR                               |
| B: A plus a "safe workflow change" check for `.github/**` | about 23%                    | A new guardrail and ADR; judges workflows |
| Keep as is                                                | 39%                          | Andy's hand merge stays the bottleneck    |

## Consequences

- Good: product prompts, the baseline engine and catch-up entries merge through the queue like other code. A new read-only step ships without a workflow edit.
- Bad: build agents may now edit those files (CODEOWNERS no longer denies them), and an engine bug could loosen a managed repo's settings or a bad catch-up entry could open tickets in every managed project. Tests, both review agents, the baseline drift page and the catch-up caps cover it. A typo'd step name now runs read-only rather than being refused. Risk: [R-AI-619](../../security/risks/R-AI-619.md).
