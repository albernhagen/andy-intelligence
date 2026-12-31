---
title: Build agents may edit workflows
status: proposed (AI-1281; accepted when Andy merges its PR); amended by 0731 (the rest of `.github/`; a fix may repair a workflow its PR changes), 0744 (an update from main may push the workflow files main brings in)
date: 2026-12-29
amends: 0063 (the profile no longer denies `.github/workflows/`), 0413, 0612
---

# 0643 — Build agents may edit workflows

AI-1281, the last step of ADR-0612's plan. A PR's workflow could reach credentials the secrets check (ADR-0596) didn't guard. Now each one sits in an environment the check guards: the Claude token (`agent`, `review`, `preview-check`; ADR-0611, AI-1311), the API key (AI-1297), the Terraform plan identity and its secrets (`plan`; ADR-0622, AI-1314) and the preview deployer (`preview`; ADR-0637). A PR that changes a workflow is a protected-path PR, so the check refuses all of them to its runs.

## Decision

- **The profile's `Edit(//**/.github/**)` narrows** to `Edit(//**/.github/*.*)` (`.github`'s own files: `dependabot.yml`, `trivyignore.yaml`, `AGENTS.md` …) and `Edit(//**/.github/actions/**)`; `CODEOWNERS` keeps its own rule. `BUILD_DENIED_GLOBS` follows (a test keeps them equal). Only the build step may edit `.github/workflows/`: sync, fix and improve get `Edit(//**/.github/workflows/**)` back (`WORKFLOW_DENY`), whatever CODEOWNERS says. Other `.github/` subfolders a repo adds later (`.github/scripts/`, `ISSUE_TEMPLATE/`) are editable on purpose, like workflows: they stay kept paths, so Andy merges them, and a PR changing them gets no guarded secrets.
- **Only a build publishes a workflow file.** Sync, fix, improve and agent deletes refuse `**/.github/workflows/**` (`WORKFLOW_GLOBS`), whatever the repo's CODEOWNERS says.
- **Workflows write only for that run.** Publish asks the run's one push grant with `workflows: true` when its change has a file under `.github/workflows/`. The control plane adds `workflows: write` to that token only if the App's installation accepted it (`appAccess`); every other token stays contents and pull requests.
- **Not accepted: the workflow files are held.** The grant says `workflows: false` with the installation page. Publish leaves those files out of the commit, pushes the rest, and the PR opens with "Incomplete: don't merge yet", the held files and a "Needs you" line linking the page, which the merge card shows. Andy accepts, then runs the build again. A change that is only workflow files is refused with the same link.
- **Andy still merges.** `.github/**` stays a kept path (CODEOWNERS), so the gate holds every such PR for him.

## Consequences

- Tickets that change workflows auto-build instead of being skipped.
- A build-written workflow runs on its own PR before Andy merges it, without the guarded secrets: the secrets check refuses every guarded environment to its runs. It still gets the PR's `GITHUB_TOKEN`, any secret left at repo level, and the runner. Andy's review is the control for what it does after merge.
- Managed repos get this with the platform files: their profile is this one, and their CODEOWNERS seed keeps `.github/**`.
