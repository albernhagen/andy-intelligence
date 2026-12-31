---
title: Build agents may edit Terraform, and only Andy merges it
status: proposed (AI-1453; accepted when Andy merges its PR)
date: 2026-12-31
amends: 0063 (the profile no longer denies `infra/`), 0124 (`infra/` is kept in any folder), 0413
---

# 0718 — Build agents may edit `infra/`

AI-1453, the last piece of AI-1438 (let builds change Terraform, on a PR only Andy merges). The profile denied `infra/` to every agent because `terraform plan` runs a PR's code next to cloud credentials (ADR-0063, R2), so every ticket needing a cloud resource waited for a session.

## Decision

- **A build may edit `infra/` in any folder.** The profile's `Edit(//**/infra/**)` goes, and `BUILD_DENIED_GLOBS` follows.
- **`template/infra/` stays denied.** It is copied into every new project, so a mistake there spreads.
- **Only a build.** Sync, fix and improve keep the deny, and their publish and agent deletes refuse it (`BUILD_ONLY_GLOBS`, AI-1452), whatever the repo's CODEOWNERS says.
- **Only Andy merges it, at any depth.** `infra/**` becomes `**/infra/**` in `KEPT_PATHS`, `HIGH_RISK_PATHS`, the gate's `PROTECTED_GLOBS` and both CODEOWNERS files. Otherwise a build could change `apps/x/infra/` on a PR that merges by itself.
- **Unchanged:** `.terraform-version` and the other denies, the denied reads of `*.tfvars`, state and `.terraform/`, and how applies run (ADR-0658, ADR-0670).

## Before this merges

1. AI-1451 (ADR-0720) is deployed and its `plan-approval` environment set up: a PR changing `infra/` gets no plan credentials until Andy approves that run.
2. AI-1452 is merged: the merge card says what to check in a Terraform PR. Done 2026-12-31.
3. Every managed project's plan job is behind the secrets check. Checked for medi on 2026-12-31: its plan job names the `plan` environment, the control plane's App approved its last five PR runs there, and its cloud identity accepts only that environment. Its workflow has no approval job yet, so since AI-1451 its infra PRs are refused a plan: safe, but without a plan to read until medi adds one.

## Consequences

- Tickets that change Terraform build instead of being skipped.
- Andy's review of the diff and plan is the control: after his merge, allowlisted adds and in-place updates apply without asking (ADR-0665); in a managed project, by its own workflow's rules.
- A kept `infra/` folder deeper in a repo now waits for Andy too, even when it holds no Terraform.

## Undo

Put `Edit(//**/infra/**)` back in `platform/executor/profile.json` and `**/infra/**` back in `BUILD_DENIED_GLOBS`, in place of the two `template/infra` entries. Keep the wider merge rule: it only makes more PRs wait.
