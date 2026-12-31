---
title: Files that grant access are owner-merge files
status: proposed (Andy approved protecting sign-in, token and sandbox code on 2026-12-31; accepted when he merges its PR)
date: 2026-12-31
amends: 0124, 0659 (the owner-merge list gains the files that grant access)
---

# 0748 — Files that grant access are owner-merge files

AI-1506. Some files decide who may sign in, which project a caller sees, how tokens and secrets are handed out, and what the build sandbox allows. The merge check held them only in `low-risk` mode (`HIGH_RISK_PATHS`). Both projects use Merge when green (`all-clean`), so a session's PR on them could merge and deploy with no person reading it. The gate already held some of them, but only on PRs a build agent opened.

## Decision

`KEPT_PATHS` and both CODEOWNERS files gain these, so Andy merges them in every merge mode, on Autopilot too:

| Path                                    | What it controls                                            |
| --------------------------------------- | ----------------------------------------------------------- |
| `scripts/executor-*`                    | The build sandbox, and which changed files a task publishes |
| `apps/api/src/auth.ts`                  | Who may sign in                                             |
| `apps/api/src/project-access*`          | Which projects a caller may read or change                  |
| `apps/api/src/github/token*`            | GitHub tokens for CI jobs                                   |
| `apps/api/src/github/agent-token-sync*` | The Claude token copied to each project's repo              |
| `apps/api/src/github/run-gate*`         | Which CI jobs may read secrets                              |

The merge card asks about each kind apart: sign-in, project access, tokens and secrets, build sandbox (`PROTECTED_FILE_ASK`).

## Measured (30 days to December 31, 791 merges)

Counted: merged PRs that touch the paths, touch no file already on the list, and were merged by the platform and not by Andy.

| List                                         | More merges by hand a month |
| -------------------------------------------- | --------------------------- |
| **These paths**                              | **29**                      |
| The same, with all of `apps/api/src/github/` | 77                          |

## Options considered

- **All of `apps/api/src/github/`** (the review's list). Safest. Rejected as the default: most of the 48 extra PRs change webhook steps and project settings, and Andy says that with many merges he doesn't really look (ADR-0659).
- **Leave the list.** No extra merges, but nobody reads a change to sign-in or tokens before it deploys.

## Consequences

- Good: no change to these files deploys unless Andy merged it.
- Bad: about one more merge a day at December's pace.
- `apps/api/src/github/webhooks.ts` still merges on green. It checks that a webhook really came from GitHub, so a harmful change there is caught only by the checks and both agent reviews ([R-AI-1506](../../security/risks/R-AI-1506.md)).
- CODEOWNERS also tells update and fix tasks what they may not edit. An update from main can't resolve a conflict in these files, and a fix may edit one only when its PR already changes it (ADR-0731). Builds still edit them.
- Managed projects: the platform's merge check uses the same list for every project, so a file at one of these paths waits at once. Their own sign-in code sits elsewhere; a project names it in its CODEOWNERS.
