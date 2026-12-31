---
title: The App creates the environments Terraform plans and applies wait in, with the repo's owner as the only approver
status: proposed (AI-1483; accepted when Andy merges its PR)
date: 2026-12-31
amends: 0216 (four more environments the App creates on a baseline PR's merge), 0670 (who creates `apply` and `apply-approval` in a managed repo)
---

# 0734 — The App creates the Terraform approval environments

A GitHub environment holds a job until its rules pass. Terraform uses four: `plan-approval` and `plan` for a PR's plan (ADR-0622, ADR-0720), `apply-approval` and `apply` for merged changes (ADR-0658, ADR-0670). Until now Andy made them by hand or with a command on his computer. If nobody makes one, GitHub creates it with no rules the first time a job names it, and an approval that should wait for Andy passes by itself.

## Decision

1. **When:** each merge of a platform files PR, first or update, in a project that deploys (deploy kind not `none`) or whose workflows on `main` name one of the four. This is the setup of ADR-0216; no new trigger, credential or permission.
2. **What it creates**, only when missing:

   | Environment      | Rules                                                                               |
   | ---------------- | ----------------------------------------------------------------------------------- |
   | `plan-approval`  | One reviewer, the repo's owner; any branch; self-review allowed; no secrets         |
   | `plan`           | The App's secrets check (its answer on which runs may read the secrets); any branch |
   | `apply-approval` | `main` only; one reviewer, the repo's owner; self-review allowed                    |
   | `apply`          | `main` only                                                                         |

3. **The approver is the account that owns the repo**, read from GitHub. An organization has no one owner, so the App creates neither approval environment and says so in Needs-you. One made by hand there is right with any one person as its reviewer.
4. **One that exists is never written to.** The App compares it with the rules above. Any difference, stricter or looser, goes on the repo's "New repo setup not finished" ticket and the setup page.
5. **Each new one is read back.** A failed write, a failed read or a different answer goes on the same ticket. The next platform files merge creates what is still missing, and closes the ticket once all four are right. `plan`, `apply` and `apply-approval` take two writes; the second is tried three times. If it still fails, the environment stays half made. The App can't tell it from one somebody made that way, so point 4 applies: the ticket tells Andy to finish it in the browser.
6. **The write allowlist fixes each body** (`assertSettingWrite`): an approval environment can only be written with exactly one person as reviewer, so a bug can't create it open. No delete, no secret.
7. **Secrets stay Andy's.** The setup page names each secret a workflow reads that neither the environment nor the repo has. He may mark the step done without them, but only once all four environments are right.
8. **A missing environment never holds up setup.** Once the platform files are on `main`, the setup page gives Andy a card with a link, so he can create it without waiting for the next merge. The brief, the plan and builds go on meanwhile. One that differs comes first, before those.

The rules live in one place, `platform/baseline/apply-environments.mjs`. The App, the guided deploy and `pnpm plan-env` (which now serves this repo only) all use them.

## Options considered

- **Repair one that differs.** Rejected: the App can't tell Andy's own rule from a mistake, and a repair could drop a reviewer.
- **Complete one GitHub made with no rules, or one the App left half made.** Rejected for the same reason: it looks the same as one Andy set that way on purpose. The ticket tells him.
- **Show a difference on the setup page only.** Rejected: an approval that lost its reviewer lets a Terraform change through, and nobody opens that page after setup.

## Consequences

- A new project needs no step for these environments. The guided deploy finds `apply` and `apply-approval` ready and still sets the secrets, billing roles and variables.
- A rule Andy adds on purpose keeps the ticket coming back at each platform files merge until he takes it off.
- The setup page reads up to 60 of the project's own workflow files and up to 15 more GitHub answers, cached for a minute.
- Not yet proven on a real repo: that the App's Administration permission is enough to set a required reviewer. GitHub's docs say it is. If not, Needs-you says "HTTP 403" and which environment.
