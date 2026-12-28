---
title: The preview deployer accepts only jobs in a preview environment behind the secrets check
status: proposed (AI-1300; accepted when Andy merges its PR)
date: 2026-12-28
amends: 0622 (the preview deployer no longer stays on every pull_request run), 0114 (PR previews); builds on 0636 (the preview environment)
---

# 0637 — The preview deployer accepts only jobs in a `preview` environment

AI-1300, before build agents may edit workflows (AI-1281). A managed repo's preview deployer (`<service>-pr-deploy`) federates from every same-repo `pull_request` run, and that run executes the PR's own workflow file. So a PR that rewrites `preview.yml` gets a token that can push images to the preview registry and change or delete the preview service before Andy reviews it. ADR-0622 left this as residual. This closes it with the same pattern as the plan identity.

## Decision

- **project-env maps `attribute.preview_deploy`** to `yes` when the token's `event_name` is `pull_request` and its whole `sub` is `repo:<owner>/<repo>:environment:preview` or the immutable `repo:<owner>@<owner id>/<repo>@<repo id>:environment:preview` (AI-1314). `preview_deployer_wif` binds `attribute.preview_deploy/yes` instead of `attribute.event_name/pull_request`. Not a suffix match: a PR could name an unguarded environment such as `x:environment:preview`, whose subject would end the same way. The provider's condition still pins the repo by name and ID.
- **The template's `preview.yml` `preview` and `remove` jobs name `environment: preview`.** Its protection rule is the App's secrets check, which AI-1299 (ADR-0636) adds to `GATED_ENVIRONMENTS` and new-project setup creates in each managed repo. The check opens it to an open same-repo PR that changes no protected path, and to a closed PR's run that started after it closed (the tag removal).
- **A `preview-scope` job** with no environment, secrets or ID token runs `review-owner-check` in `scope` mode (the same list as `SECRETS_CHECK_PATHS`). When the PR changes a protected path, both cloud jobs skip instead of failing on a refused environment. It only decides how the check reports: the control plane makes the real decision.

## Consequences

- A PR that changes a workflow, CODEOWNERS or another protected path gets no preview after that change. A tag it got earlier stays until the 10-tag cap trims it.
- Depends on AI-1299 (PR 1226, merged Dec 28): until it is deployed, `preview` is either missing (GitHub creates it with no rule, so nothing is gated) or refused by the secrets check.
- Order per managed repo, or previews fail to sign in: AI-1299 merged and deployed; the repo's baseline update PR with the new `preview.yml` merged; the `preview` environment exists with the App rule; then Andy applies project-env (1 in-place provider change, 1 binding replaced). Runbook `project-env.md`.
- Out of scope: the main deployer (main-only workflows). The preview check identity keeps its own `preview-check` environment; the same PR (AI-1316) makes its mapping compare the whole subject in both formats too, so repos made after 15 July 2026 can use it.
- Undo: apply project-env at the previous commit; the `environment:` lines are harmless without the binding.
