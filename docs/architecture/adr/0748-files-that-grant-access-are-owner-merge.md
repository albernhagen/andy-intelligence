---
title: Files that grant access are owner-merge files
status: proposed (Andy approved protecting sign-in, token and sandbox code on 2026-12-31; accepted when he merges its PR)
date: 2026-12-31
amends: 0124, 0659 (the owner-merge list gains the files that grant access)
---

# 0748 — Files that grant access are owner-merge files

AI-1506. Some files decide who may sign in, which project a caller sees, how tokens and secrets are handed out, and what the build sandbox allows. The merge check held them in `low-risk` mode at most (`HIGH_RISK_PATHS`). Both projects use Merge when green (`all-clean`), so a session's PR on them could merge and deploy with no person reading it. The gate already held some of them, but only on PRs a build agent opened.

## Decision

`KEPT_PATHS` and both CODEOWNERS files gain these, so Andy merges them in every merge mode, on Autopilot too:

| Path (under `apps/api/src/` unless it says otherwise)  | What it controls                                            |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `scripts/executor-*`, `platform/executor/profile.json` | The build sandbox, and which changed files a task publishes |
| `auth.ts`, `firebase.ts`                               | Who may sign in                                             |
| `project-access*`                                      | Which projects a caller may read or change                  |
| `github/token*`                                        | GitHub tokens for CI jobs                                   |
| `github/agent-token-sync*`                             | The Claude token copied to each project's repo              |
| `github/run-gate*`, `packages/domain/src/run-gate*`    | Which CI jobs may read secrets                              |
| `mcp/oauth*`, `mcp/tokens*`, `mcp/endpoint*`           | MCP sign-in and its access tokens                           |

The merge card asks about each kind apart: sign-in, project access, tokens and secrets, build sandbox (`PROTECTED_FILE_ASK`). A session's PR gets no such card: the board links it on GitHub.

Andy approved the first four kinds as paths. The pre-push review found that sign-in tokens are verified in `firebase.ts`, the secrets decision is made in `packages/domain`, the sandbox's rules sit in `profile.json`, and MCP has its own tokens, so those are here too.

## Measured (December, 790 merges)

Counted: merged PRs that touch the paths, touch no file already on the list, and were merged by the platform and not by Andy. Test files on these paths count too.

| List                                             | More merges by hand a month |
| ------------------------------------------------ | --------------------------- |
| **These paths**                                  | **33**                      |
| The four paths as first named (all of `github/`) | 77                          |

## Options considered

- **All of `apps/api/src/github/`** (the review's list). Safest. Rejected as the default: most of the extra PRs change webhook steps and project settings, and Andy says that with many merges he doesn't really look (ADR-0659).
- **Leave the list.** No extra merges, but nobody reads a change to sign-in or tokens before it deploys.

## Consequences

- Good: no change to these files deploys unless Andy merged it.
- Bad: about one more merge a day at December's pace.
- `apps/api/src/github/webhooks.ts` still merges on green. It checks that a webhook really came from GitHub, so a harmful change there is caught only by the checks and both agent reviews ([R-AI-1506](../../security/risks/R-AI-1506.md)).
- CODEOWNERS also tells update and fix tasks what they may not edit. An update from main can't resolve a conflict in these files, and a fix may edit one only when its PR already changes it (ADR-0731). Builds still edit them.
- Managed projects: the platform's merge check uses the same list for every project, so a file at one of these paths waits at once. Their own sign-in code sits elsewhere; a project names it in its CODEOWNERS.
