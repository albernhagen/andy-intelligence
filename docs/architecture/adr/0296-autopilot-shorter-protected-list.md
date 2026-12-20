---
title: On Autopilot, only core protected paths hold an agent's PR for Andy; kept paths drop the merge rule's documents, the coordinator procedure and evals
status: proposed (Andy chose this on 2026-12-13 in AI-836; accepted when he merges its PR); amended by 0329 (core list narrowed to files that judge or merge a PR or hold a credential; tooling only off Autopilot)
date: 2026-12-13
amends: 0050 (the gate's protected paths depend on Autopilot), 0124 and 0224 (the kept paths)
---

# 0296 — On Autopilot, only core protected paths hold an agent's PR for Andy

AI-836. Of the last 50 PRs merged to `main` (Dec 4 to 13), 40 touched a path in the gate's protected list (`PROTECTED_GLOBS` plus `TOOLING_GLOBS`, `packages/domain/src/gate.ts`), so an agent-built PR with that change waits for Andy's merge. The top hits were files our own rules ask for in most PRs: ADRs (28), security docs (27), contracts (26) and MCP tools (23), then `platform/**` (14), `apps/api/src/github/**` (13) and `scripts/**` (12). The kept paths (`KEPT_PATHS`, Andy merges in every mode) held 17 of 50, 8 of them for `.github/workflows/claude-executor.yml`.

Andy (Dec 13): on Autopilot, run it mostly automatically, except where a change is very impactful or risky; off Autopilot, keep the stricter list.

## Decision

- **Two lists.** `PROTECTED_GLOBS` is the core list, protected at every level: CI and workflows, CODEOWNERS, infra, the executor's sandbox profile, every script (`scripts/**`: workflows run many of them with deploy, merge or push credentials), every procedure (`platform/procedures/**`: prompts that steer later agents and reviews), the baseline's settings engine and lists, agent rules and agent config, data rules, the executor's result schema, the code host (`packages/github/**`), the API's webhook, token and MCP sign-in files and `tools-merge.ts`, the gate, merge and dispatch-cap code, project settings and the MCP tools that set them (`projects*`, `tools-settings*`, `settings-catalog*`, `tools-autopilot*`: how Autopilot and merge mode are read and set), auth, payment and migration code, and the tooling globs. `PROTECTED_UNLESS_AUTOPILOT_GLOBS` adds the rest of today's list: `platform/**` (evals and the baseline's plan and format code), `docs/security/**`, `docs/architecture/adr/**`, `packages/contracts/**`, `apps/api/src/github/**`, `apps/api/src/app.ts`, `apps/api/src/mcp/**`, the dispatchers and `permission*`.
- **Which applies.** The gate reads the project's `autopilot` switch. On: core only. Off: both lists, as before. A project stored before the `autopilot` field reads as on (its schema default, ADR-0247), like every other Autopilot behaviour; a gate caller that passes no value gets the full list. CODEOWNERS paths from the base branch apply at every level.
- **Kept paths** drop, at every level: the ADR 0124 and 0134 documents, `coordinate.md`, `coordinating-sessions.md` and `platform/evals/**`. Code is the merge rule; those files describe it, serve interactive sessions or measure prompts. `threat-model.md`, `ship-pr.md` and `verify*` stay kept: they steer agents and reviews (security review on PR 802). `KEPT_PATHS`, `.github/CODEOWNERS` and the seed `template/.github/CODEOWNERS` change together (`merge-paths.test.ts`).
- **Unchanged:** the executor profile's edit denies, the publish step's refusals, `HIGH_RISK_PATHS` (low-risk mode), both review agents, every required check.

## Considered options

| Option (last 50 merges)                                | Agent PRs held on Autopilot | Cost                                                               |
| ------------------------------------------------------ | --------------------------- | ------------------------------------------------------------------ |
| A: trim docs, contracts, MCP, platform for every level | 28 of 50                    | Route wiring, permission table and most executor scripts stay held |
| **B on Autopilot, today's list off it (chosen)**       | 25 of 50                    | Those files rely on tests and both review agents on Autopilot      |
| Keep as is                                             | 40 of 50                    | About 80% of agent PRs wait for Andy                               |

## Consequences

- The security review on PR 802 kept every script, every procedure, project settings and their MCP setters in the core list; Andy's pick was about 22 of 50 before that, 25 after.
- Good: most feature PRs (MCP tool, contract field, ADR, risk file) merge on green checks and clean reviews when the project is on Autopilot. Turning Autopilot off brings the old list back at once.
- Bad: on Autopilot an agent PR can change the API's route wiring, the permission table, contracts, ADRs and security docs without Andy. A wrong permission entry or an unauthenticated route would ship if both reviews miss it. `claude-executor.yml` still holds most kept-path PRs; only a structural split of that workflow would change that. Risk: [R-AI-836](../../security/risks/R-AI-836.md).
