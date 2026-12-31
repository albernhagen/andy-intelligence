---
title: A change to sign-in, token or sandbox code waits for Andy only when it widens access
status: proposed (Andy chose "Yes, only when access widens" on 2026-12-31; accepted when he merges its PR)
date: 2026-12-31
amends: 0124, 0659 (a second path list, held by what the security review says), 0329 (cleared files leave the gate's core list on Autopilot)
---

# 0748 — A change to sign-in, token or sandbox code waits for Andy only when it widens access

AI-1506. Some files decide who may sign in, which project a caller sees, how tokens and secrets are handed out, and what the build sandbox allows. Under Merge when green (`all-clean`), a session's PR on them merged and deployed with no person reading it. The gate held many of the same files, always, but only on PRs a build agent opened.

The December 31 system review proposed making them owner-merge files. Andy: "Because i get so many PRs now i do just rubber stamp approve them. If my attention is required I need to know why. I want to err on the side of more automation, not less." A hold he doesn't read protects nothing.

## Decision

The security review answers one more question about every PR: does it give anyone or anything more access than before? If yes, it writes one sentence saying who gets what.

- `ACCESS_PATHS` (`merge-paths.ts`) lists the files: `scripts/executor-*`, `platform/executor/**`, `packages/domain/src/run-gate*` and, in `apps/api/src/`, `auth.*`, `firebase.*`, `project-access*`, `github/**`, `mcp/oauth*`, `mcp/tokens*`, `mcp/endpoint*`.
- A PR that changes one waits for Andy when the review says access widens, in every merge mode. He reads the sentence in the Needs-you note of a build agent's PR, and on the board card of a session's PR.
- When the review says it doesn't, the files hold no PR by themselves. On Autopilot they also skip the gate's core list, so a build agent's PR merges like a session's.
- No answer for exactly this commit counts as wider, and the note says that instead.

`review-gate.mjs` writes the answer as a hidden line at the top of the review's comment, above any text an agent wrote, as it does for new packages (ADR-0710). A PR that changes the review code or a workflow could write such a comment itself, so for it only the control plane's record of the review started from `main` counts (ADR-0715).

The files aren't in CODEOWNERS, so update and fix tasks may still edit them.

## Measured (December, 790 merges)

PRs that touch the paths, touch no owner-merge file, and that the platform merged:

| Rule                                                       | More merges by hand a month                         |
| ---------------------------------------------------------- | --------------------------------------------------- |
| Hold every PR on the ticket's four paths                   | 77                                                  |
| Hold every PR on a shorter list (no webhooks, no settings) | 33                                                  |
| **Hold only the ones that widen access**                   | Not measured: the review never answered this before |

## Options considered

- **Hold every PR on these files.** No agent's judgement involved. Rejected: Andy approves them unread.
- **Leave it automated.** Both reviews already block a high finding. But a change can widen access on purpose, with no bug for a review to report, and nobody would hear of it.

## Consequences

- Good: a merge he is asked for comes with the reason, and the build agents' PRs on these files stop waiting when nobody gains access.
- Bad: one agent's judgement decides, and the PR's text can try to steer it ([R-AI-1506](../../security/risks/R-AI-1506.md)).
- A PR open when this deploys has no answer on its commit, and an update from main carries the old review forward, so on these files it waits until its next real push.
- Managed projects: these paths are this repo's. A managed project's review starts answering the question once it merges its next platform files update; a managed repo with a file at the same path (such as `apps/api/src/auth.ts`) waits for Andy until then.
