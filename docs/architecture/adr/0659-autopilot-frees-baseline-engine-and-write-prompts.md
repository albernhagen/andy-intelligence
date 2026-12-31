---
title: On Autopilot, the baseline engine and the write steps' prompts merge on green checks and both reviews
status: proposed (Andy chose "All four" on Dec 29 in the thread "Make Autopilot need me less"; the coordinator took the recommended "Safe set, with a clear ask" for this part; accepted when he merges its PR); amended by 0731 (a fix may edit a listed file its PR already changes); amended by 0745 (on Autopilot a workflow edit that adds no access merges once both reviews started from main passed); amended by 0748 (proposed: files that grant access wait only when the security review says access widens)
date: 2026-12-29
amends: 0124, 0224, 0296 (what the kept list holds, and that it depends on Autopilot)
---

# 0659 — On Autopilot, the baseline engine and the write steps' prompts merge on green checks and both reviews

AI-1366 (epic AI-1362: need Andy only when work stops). From Dec 15 to 29, Andy merged 147 of 405 PRs by hand (109 of them in the last week). He requested no changes and none were reverted, but he says the volume means he doesn't really look. Every kept path (`KEPT_PATHS`, `packages/domain/src/merge-paths.ts`) held its PR in every mode, so PRs touching the baseline engine or the write steps' prompts (`baseline.mjs`, `files.mjs` and `build.md` were each in 11) waited for him, even though both agent reviews read them.

## Decision

- **Kept at every level** (`KEPT_PATHS`): what decides what can merge (`merge-*`, `gate*`, CODEOWNERS, the baseline's GitHub settings), the files the agent reviews skip (`SECRETS_CHECK_PATHS`, ADR-0608: `.github/**`, `.claude/settings*.json`, `.mcp.json`, `platform/actions/**`, `scripts/review-*`, `scripts/git-env.mjs`), the review prompts, agent rules and `infra/**`. Unchanged.
- **Kept only off Autopilot** (`KEPT_UNLESS_AUTOPILOT_PATHS`): the baseline engine and lists (`baseline.mjs`, `files.mjs`, `github.mjs`, `onboard.mjs`, `manifest.json`, `parity.json`) and the write steps' prompts (`ship-pr.md`, `verify*`, `build*`, `fix*`, `sync*`). Both agent reviews read these and every required check runs, so on Autopilot they merge on green like any other file. `mergeVerdict` reads the project's Autopilot switch (`MergeFacts.autopilot`); an unknown switch counts as off.
- **CODEOWNERS still lists both lists.** It is also the sync and fix agents' Edit deny list (`scripts/executor-profile.mjs`) and the publish steps' refusal list, so shortening it would let those agents edit merge rules' neighbours. Instead, on Autopilot the gate drops the CODEOWNERS lines that name a `KEPT_UNLESS_AUTOPILOT_PATHS` entry (`withoutAutopilotKept`, `decideGate`, `baselineOwnerFiles`). Any other line, a managed repo's own included, still holds.
- **The gate adds the secrets check** (`packages/domain/src/run-gate.ts`, not its test) to its core list. Otherwise the core list is unchanged: ADR-0329's security review kept the scripts that run with credentials or act as checks, the baseline engine for agent PRs, the code host package, the settings tools and the check definitions.
- **What reaches Andy says what to look at.** Each kind of protected file (`PROTECTED_FILE_ASK`, `packages/domain/src/protected-file-list.ts`) names what it controls and what to check: workflows, merge rules, managed project files, review steps, credentials and access, agent rules, git hooks and infrastructure. The inbox card shows it, and MCP `list_needs_me` returns it as `protectedAsk`.

## Measured (Andy's 147 hand merges, Dec 15 to 29, with this repo's CODEOWNERS)

| Rule         | Would still wait for Andy |
| ------------ | ------------------------- |
| Before       | 147                       |
| **This ADR** | **126**                   |

The 21 freed are mostly session and agent PRs on the write prompts and baseline lists. Agent PRs on `baseline.mjs` and `files.mjs` stay held by the gate's core (ADR-0329). The rest are mostly workflows (the agent reviews skip them, so Andy is their only reviewer: `claude-executor.yml` was in 18) and access files the gate's core holds (`project-access.ts` 16). That fortnight was heavy on security and deploy work, so typical weeks should hold fewer. Spike AI-1367 checks whether a review run from main's code could read workflow PRs safely, so that they could leave the list.

## Considered options

| Option                                 | Saved (first count, without CODEOWNERS) | Cost                                                                                      |
| -------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------- |
| **Safe set with a clear ask (chosen)** | 26 (21 counted with CODEOWNERS)         | Baseline engine and write prompts rely on both reviews and checks on Autopilot            |
| Also free the code host package        | 35                                      | The code that calls GitHub with the App's token merges on agent review alone              |
| Also free the executor workflow        | 45                                      | Workflow PRs get no agent review (ADR-0608), so they would merge with nobody reading them |
| Keep the list                          | 0                                       | Andy keeps hand-merging PRs both agents already reviewed                                  |

## Consequences

- Good: PRs that only change the write steps' prompts or the baseline lists merge on Autopilot. What still waits for Andy tells him the risk to check.
- Bad: a weakened write prompt or baseline file could ship with only the agent reviews reading it (R-AI-1366).
- Managed projects: the same `mergeVerdict` and gate judge them, so they get the rule when their Autopilot is on. Their CODEOWNERS (template) keeps the full list, with a comment naming which lines Autopilot skips.
