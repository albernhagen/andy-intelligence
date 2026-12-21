---
title: "Screenshots inform, never gate: CI renders a PR and its base and shows the changed screens in the PR"
status: proposed; amended by 0370 (a Before and after pull request artifact replaces the table and the `screenshots` branch, AI-970)
date: 2026-12-01
amends: 0059 (a visual diff no longer fails CI; no images are stored in the repo's tree for the check), 0153 (CI writes the before-and-after table; nobody runs a command)
---

# 0176 — Screenshots inform, never gate

AI-464: Screenshots stop being a merge gate. Andy, 2026-12-01: "Should screenshots really be a gate? It feels like that should be removed as a guard (and when there are changes we just put them in the PR to be informational of what changed and when/where)". This replaces the first draft of this ADR (AI-442: Screenshot refresh in CI, never merged), which kept the gate and had a bot commit the images.

## Context

`ui-screenshots` compared every screen with a PNG stored in the repo (`apps/web/e2e/__screenshots__`, ADR-0059: Visual checks) and failed on any diff. The images had to be Linux renders from CI's Playwright image, so every UI PR borrowed Andy's Mac and Docker. Two PRs that touched one screen conflicted on a binary file, and a merge could leave `main` red until someone rendered again. The check found few bugs: what breaks is behaviour, which the specs assert without images.

## Decision

| Part                                                                                            | What it does                                                                                                                                                                                                                                                                                    | Holds                                                                           |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `ui-screenshots` (required check, a `pull_request` run)                                         | Renders the base commit's screens, then runs the PR against those renders with `--update-snapshots=changed`: a screen that looks different is rewritten and passes. Only what a spec asserts about behaviour fails. Uploads each changed or new screen, before and after (`screenshot-changes`) | What it always held: a read-only token, the PR run's own cache scope            |
| `screenshot-report.yml` (`workflow_run` of that check; or `workflow_dispatch` with a PR number) | The default branch's `scripts/screenshot-report.mjs` only: reads the artifact as data, stores the images on the `screenshots` branch under `pr-<n>/`, writes the before-and-after table in the PR description; removes the table when no screen changed                                         | The job's own token: `contents: write`, `pull-requests: write`, `actions: read` |

- **The gate.** `ui-screenshots` stays required. It fails on a failed assertion, a crash or a timeout, never on how a screen looks. Pushes to `main` run the specs with no comparison.
- **No stored images.** The before images are the base's own renders, made in the same job with the same browser image, so nothing in the repo can drift and no PR commits PNGs. `apps/web/playwright.config.ts` compares screenshots only when `SCREENSHOT_COMPARE=1`, which only the check sets; a local run asserts behaviour only. The PNGs still in `apps/web/e2e/__screenshots__` are read by nothing; a follow-up PR deletes them (Andy, 2026-12-01: "Out of the repo, shown on the PR"), apart from this one so it doesn't conflict with every PR that still changes one.
- **If the base can't be rendered** (it fails to install, or its Playwright doesn't match the image): the PR's specs still run, with a warning and no comparison.
- **Why the images go to a branch.** A PR description can only show an image that has a URL. Rows link raw files on the `screenshots` branch pinned to the storage commit, so a row stays true after later pushes. Public repos only.
- **No PR code runs with the write token.** `workflow_run` and `workflow_dispatch` run the default branch's workflow file; the job checks out the default branch. The PR is found from the run's own head commit and branch as GitHub reports them, never from the artifact. Runs of forks get no job.
- **What it accepts.** An artifact holding only `before/` and `after/`, regular files named `[A-Za-z0-9._-]+.png` with a PNG signature; at most 60 screens, 5 MB each, 100 MB in all; every before has an after. Anything else fails the run with nothing written.
- **What it pushes.** One commit on top of the `screenshots` branch (created when missing), replacing only `pr-<n>/`; a plain push, tried 3 times if another report got there first. Never the default branch or a protected branch. A push with the job's token starts no workflow.
- **Not built.** Removed screens are not listed. Old `pr-<n>/` folders are not pruned: deleting the `screenshots` branch at any time loses only the images in old PR descriptions.
- **The first draft's control-plane token is gone:** nothing is pushed to a PR branch, so no check has to start from a bot commit and `TOKEN_POLICY` is unchanged.

## Managed projects

Both parts are baseline actions (`platform/actions/ui-screenshots`, `platform/actions/screenshot-report`, ADR-0038). A managed web UI calls them from two thin workflows; its Playwright config needs the `SCREENSHOT_COMPARE` line.

## Consequences

- No UI PR needs a Mac, Docker, a stored PNG or a table command. `pnpm --filter @andy/web screenshots:update` and `pnpm screenshots:table` are removed.
- Two PRs that change one screen no longer conflict, and `main` can't go red from an image.
- An unintended visual change no longer blocks a merge: the reviewer sees it in the PR description and decides.
- A PR's `ui-screenshots` run installs and renders twice (about twice as long; cap 20 minutes).
- A workflow on `main` holds `contents: write`: risk R-AI-464.
