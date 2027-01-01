---
title: On Autopilot, the gate's core list holds only files that judge or merge a PR or hold a credential
status: proposed (Andy chose this on 2026-12-19 in the "Review why auto-built features are slow" review, option B; accepted when he merges its PR); amended by 0748 (proposed: files that grant access wait only when the security review says access widens)
date: 2026-12-20
amends: 0296 (what is in the core list; test files under core script directories; tooling only off Autopilot)
---

# 0329 — On Autopilot, the gate's core list holds only files that judge or merge a PR

AI-980 (epic AI-977: merge agent PRs within a day). After ADR-0296, the gate (`protectedFiles`, `packages/domain/src/gate.ts`) still flagged 25 of the 36 agent PRs (`agent/*` branches) opened Dec 10 to 20 as `protected_path` with Autopilot on, so they waited for Andy's merge; the median agent PR waited 75 h. The common hits did not judge or merge anything: MCP settings tools (`settings-catalog.ts` 5, `tools-settings*` 4, `tools-autopilot.ts` 4), `apps/api/src/github/webhooks.ts` (4) and `connection.ts` (2), tooling files (`eslint.config.js` 3, `lefthook.yml` 2, `Dockerfile` 2, `package.json`), test files under `scripts/` and `platform/baseline/`, procedures that are not reviews (`refine.md`, the weekly review prompts) and `platform/baseline/catch-up.json`.

## Decision

- **Core list (`PROTECTED_GLOBS`, every level)** keeps what judges or merges a PR or holds a credential: `.github/**`, CODEOWNERS, `infra/**`, the executor's sandbox and actions, the baseline engine (`platform/baseline/*.mjs`, `manifest.json`, `github/**`: it writes managed repos' workflows and settings), every script under `scripts/` (workflows run them with credentials or as checks), the review procedures (`adversarial-review*`, `security-review*`, `threat-model.md`), agent rules and agent config, data rules and the executor's result schema, the code host, the API's token and MCP sign-in files, `tools-merge.ts` and the MCP settings tools (`settings-catalog*`, `tools-settings*`: they pass `onlyTighten`, the opt-in to the "MCP may only tighten merge mode" rule, so the rule is only as safe as its call sites; security review on PR 873), the gate, merge, queue, dispatch-cap and project settings code (`projects*` holds that rule), auth, payment and migration code, package registry config (`.npmrc`, `.yarnrc*`, and now `.pnpmfile.cjs`), and the files that define what the required checks and installs run (every `package.json`: scripts and `pnpm` settings; `pnpm-workspace.yaml`: install rules; every `vitest.config.*`, the root one with the coverage floors; `lefthook.yml` and `.gitattributes`, which run on Andy's machine once he pulls main; both reviews on PR 873).
- **Moved to `PROTECTED_UNLESS_AUTOPILOT_GLOBS`** (still protected off Autopilot): the other procedures and baseline lists (under `platform/**`), `apps/api/src/github/webhooks.ts` and `connection.ts`, the MCP Autopilot tools (`tools-autopilot*`: list and undo, they set no setting; under `apps/api/src/mcp/**`), `context-budget.json`, and the rest of the tooling globs (`TOOLING_GLOBS`: lockfiles, other tool configs such as `eslint.config.js`, tsconfig and Prettier config, `Makefile`, `Dockerfile`).
- **Test files under core script directories** (`scripts/**/*.test.*`, `platform/baseline/*.test.mjs`) do not hold a PR on Autopilot. The exemption only lifts the `scripts/**` and `platform/baseline/*.mjs` globs: any other core glob (a nested `.github`, `AGENTS.md`), the tests of the review scripts (`scripts/**/*review*`, any depth: `review-gate`, `agent-review-*`, `security-review-coverage`), and CODEOWNERS paths still hold, and a rename counts under both names.
- **Unchanged:** off Autopilot (or unknown) the gate flags exactly the paths it flagged before (checked over the same 36 PRs: identical, 32 of 36); kept paths (CODEOWNERS, ADR-0224) at every level; both review agents and every required check; the executor's edit denies; the publish step still marks tooling files on the PR.

## Measured (agent PRs opened Dec 10 to 20, 36 PRs)

| Rule            | Flagged on Autopilot |
| --------------- | -------------------- |
| Before ADR-0296 | 32 of 36             |
| ADR-0296        | 25 of 36             |
| **This ADR**    | **16 of 36**         |

The 16 still held touch a script a workflow or check runs (`executor-deps`, `executor-publish`, `glossary`, coverage and ratchet scripts), the baseline engine (`plan.mjs`, `extensions.mjs`), the code host package, token, MCP sign-in or MCP settings files, the executor result schema, `projects.ts`, or the gate and merge queue. The review that asked for this counted 31 PRs (23 flagged); this count adds the PRs opened since and the closed one. The ticket aimed for 12 or fewer; keeping the MCP settings tools core costs 3 (790, 804, 820) and `lefthook.yml` 1 (742), both after security review.

## Considered options

| Option                                             | Flagged | Cost                                                                                         |
| -------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| **Judge, merge or credential files only (chosen)** | 16/36   | The webhook route and tooling rely on reviews and checks                                     |
| Also drop the MCP settings tools                   | 12/36   | An agent PR could drop `onlyTighten` and let a later MCP call loosen merge mode              |
| Also drop `scripts/**` except executor scripts     | 13/36   | Check scripts (coverage, ratchet, glossary lint) could weaken their own check unseen by Andy |
| Keep ADR-0296's list                               | 25/36   | Most agent PRs keep waiting days for Andy                                                    |

## Consequences

- Good: 20 of the 36 agent PRs (was 11) would merge on green checks and clean reviews instead of waiting for Andy.
- Bad: on Autopilot an agent PR can change the webhook route (its signature check sits in `webhooks.ts`), lockfiles (the lockfile-sources check, a core script, still pins registries) and tool configs other than the test configs (lint rules in `eslint.config.js`, a package's own test config) without Andy. Both review agents, the dependency review scan and required checks still run. Risk: [R-AI-980](../../security/risks/R-AI-980.md).
- Managed projects: the gate is shared, so every project on Autopilot gets the shorter list.
