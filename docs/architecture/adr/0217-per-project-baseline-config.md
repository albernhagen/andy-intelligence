---
title: Per-project baseline config, owner-only, with a locked security floor
status: proposed (accepted when merged)
date: 2026-12-06
amends: 0192, 0202 (update PRs and drift will skip a project's off and keep-local paths, AI-585)
---

# 0217 — Per-project baseline config

AI-582 (epic AI-581): who may turn a baseline guardrail off for one managed project, and how each deviation is recorded. Design: option A, Andy chose 2026-12-06.

## Context and Problem Statement

Update PRs overwrite every managed file that differs (ADR-0192, ADR-0202), so a managed repo can't keep its own version of a file or turn one off: the next update reverts it. Andy wants a per-project screen to adjust the baseline. Turning a guardrail off is new data on a trust boundary: it weakens what checks a PR, so it needs an owner, a reason and a floor that can't move.

## Considered Options

1. **Control-plane config** (one document per project), edited inline on the web and over MCP, mirrored into the repo's `.andy/baseline.json` by the update PR.
2. **Repo-owned config file**: every change a PR Andy merges. Slower, git-first, against web-first.
3. **Option 1 plus typed per-workflow knobs.** Deferred: add one knob only when a keep-local shows the need.

## Decision Outcome

Option 1.

| Topic          | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model          | `BaselineConfig` (`packages/contracts`): per manifest path and per ruleset rule (`<ruleset>/<type>`) a state `follow` · `off` · `keep-local`, a reason, `keptAtVersion` (keep-local); catch-up skips with a reason; an auto-update pause-until date.                                                                                                                                                                                                                                                                                                                      |
| Default        | Absent = `follow`. An opt-out names one item; items added to the baseline later are on everywhere.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Who            | Owner only (`change_baseline_config` in `permissions.ts`). Agents, the system and repo content can't change it; nothing reads a deviation from the repo.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Reason         | Required for `off`, `keep-local` and a catch-up skip (1 to 500 characters). Reasons are Andy's text, shown as data.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Security floor | `BASELINE_SECURITY_FLOOR` in `packages/domain` `baseline-config.ts`, the one list: `secret-scan.yml`, `security-scans.yml` (CodeQL, scans), `security-review.yml`; rules `protect-main/deletion`, `non_fast_forward`, `code_scanning`, `required_status_checks`, `pull_request` (without the last two the floor workflows run but no longer gate a merge; the design listed only the first three). Setters refuse them (`forbidden`); the resolver ignores a stored floor deviation and reports it (`floorIgnored`). Changing the list is a code change in a reviewed PR. |
| Resolution     | One function, `resolveBaseline(manifest, config)`: paths to write, paths not counted as drift (off and keep-local), required checks dropped (off workflows only; a keep-local workflow's checks stay required), rules off or kept local, stale entries.                                                                                                                                                                                                                                                                                                                   |
| Writes         | Optimistic: `put` succeeds only if the stored `updatedAt` is the one read (a transaction), else a conflict, so two edits (web and MCP, two tabs) never drop each other's settings.                                                                                                                                                                                                                                                                                                                                                                                        |
| Pause          | At most 90 days ahead; manual update PRs still open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Recording      | Each deviation keeps who and when; AI-586 logs each change in Settings changes with revert, AI-585 mirrors the resolved overrides into `.andy/baseline.json` (visible in git), AI-587 lists deviations in the system review.                                                                                                                                                                                                                                                                                                                                              |
| Storage        | `BaselineConfigStore` port; Firestore `baselineConfigs/{projectId}`, server-only, capped (200 items, 50 rules, 200 skips).                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### Consequences

- Good: a project can opt out of one item, visibly, with a reason, from the web; every consumer agrees through one resolver.
- Good: the floor can't be turned off by a setting, an agent or repo content.
- Bad: a non-floor guardrail (e.g. adversarial review, the agent settings file) can be turned off by the owner. Mitigation: owner-only, reason required, shown as a deviation everywhere (R-AI-582).
- Neutral: nothing reads the config until AI-585 and AI-586; this change alone alters no repo.
