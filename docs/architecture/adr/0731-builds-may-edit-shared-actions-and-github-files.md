---
title: Builds may edit shared actions and .github files; a fix may repair what its PR changes
status: proposed (AI-1471; accepted when Andy merges its PR), amended by 0745 (on Autopilot a workflow edit that adds no access merges once both reviews started from main passed)
date: 2026-12-31
amends: 0063 (fewer profile denies), 0608 (nested `.github/` folders are guarded too), 0178, 0413 and 0659 (what a fix may edit), 0643 (the rest of `.github/`)
---

# 0731 — Builds may edit shared actions and `.github` files; a fix may repair what its PR changes

Andy wants the platform to build whatever a session can. Of 103 session PRs merged Dec 22 to 31, 37 changed a file builds were refused, 21 of them in `platform/actions/`. That refusal dates from when PR jobs ran these files while holding the Claude token. Since the secrets check (ADR-0596, ADR-0608) a PR that changes `.github/**` or `platform/actions/**` gets no secret from any guarded environment, and a build may already write a workflow (ADR-0643), which can do anything an action can. Andy approved this on Dec 31.

## Decision

- **Builds may edit all of `.github/` and `platform/actions/`.** The profile drops `Edit(//**/.github/*.*)`, `Edit(//**/.github/actions/**)` and `Edit(//**/platform/actions/**)`; `BUILD_DENIED_GLOBS` follows. Auto-build no longer skips those tickets.
- **Still refused to every step:** `CODEOWNERS`, `platform/executor/**`, `.mcp.json`, `.claude/**`, `.terraform-version` and `template/infra/**`.
- **Sync, improve and agent deletes stay refused.** `BUILD_ONLY_GLOBS` is now `**/.github/**`, `**/platform/actions/**` and `**/infra/**`, whatever the profile or CODEOWNERS says.
- **A fix may edit an owner-merge file only when its PR already changes that same file.** Before, a build could open such a PR but no fix task could repair it. Publish works out the PR's files itself (PR head against its merge base on the default branch) and refuses the whole fix for any other one. The agent job leaves out the matching `Edit` rules, which cover whole folders, so publish is the control. Terraform is the exception: a fix never edits `infra/`, even on a PR that changes it, since only a build may (ADR-0718).
- **A fix that changes a workflow** asks for workflows write on its one token, as a build does; not accepted: the fix stops with the installation page.
- **The secrets check guards every `.github/` and `platform/actions/` folder**, not only the root ones (`SECRETS_CHECK_PATHS`, `review-owner-check/paths.json`), so the same rule holds wherever a build may write. A PR that changes a nested one (`template/.github/`) now gets no token, so the PR's own review jobs pass as "Andy reviews this PR himself".
- **Merging doesn't change.** These paths stay in `KEPT_PATHS`, with `platform/actions/` now at any depth too: Andy merges the PR in every mode.

## Alternatives

- Keep the refusal and use sessions: a third of the work stays off the platform.
- Let a fix edit any owner-merge file: a failing log, which is untrusted text, could then add a rules file to a PR that had none.

## Consequences

- A build can change what judges its own PR (a scan's ignore list, a check's action). Its green checks prove less there, so Andy's reading of the diff is the control ([R-AI-1471](../../security/risks/R-AI-1471.md)).
- Managed projects get this at once: their runs use this profile and these scripts, and the secrets check is central. A repo on older platform files still names the review environment for a PR that changes only a nested `.github/` folder; the check refuses it, so that review fails instead of passing as Andy's, until its next platform files update.
- The secrets check can't guard everything: a private repo without GitHub Enterprise has no such rule, and a secret kept at repo level is open to any workflow. There, an action a build edits runs on its own PR with whatever the calling job holds, and unlike a workflow it needs no extra App permission. Keep secrets in the guarded environments.
- **Undo:** put the three rules back in `platform/executor/profile.json` and `BUILD_DENIED_GLOBS`, and have `publishFix` pass an empty file list to `fixRefusals`.
