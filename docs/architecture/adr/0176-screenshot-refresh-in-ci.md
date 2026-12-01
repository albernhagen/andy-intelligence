---
title: "Screenshot refresh in CI: a dispatched workflow commits the images a PR's own screenshot check rendered"
status: proposed
date: 2026-12-01
amends: 0043 (a second fixed workflow may get a repo token), 0153 (CI can write the before-and-after table)
---

# 0176 — Screenshot refresh in CI

AI-442: Screenshot refresh in CI. Andy, 2026-12-01, on the gap review's item 1 ("a label that regenerates the PNGs and the table in CI, so your Mac is never needed"): "should all be done".

## Context

Stored screenshots (`apps/web/e2e/__screenshots__/*.png`, ADR-0059: Visual checks) must be rendered in CI's Playwright image; `pnpm --filter @andy/web screenshots:update` does that in Docker. Cloud sessions and Actions agents have no Docker, so every UI PR borrowed Andy's Mac for the images and for the before-and-after table (ADR-0153). A push made with a job's own `GITHUB_TOKEN` starts no workflows, so a bot commit made that way would leave the PR's required checks unrun.

## Decision

No PR code runs with, or beside, a write token. Two parts:

| Part                                                       | Runs                                                                                                                                                             | Holds                                                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| The PR's own `ui-screenshots` check (a `pull_request` run) | When its checks fail, it renders once more with `--update-snapshots` and uploads the stored images as the `screenshot-refresh` artifact                          | What it always held: a read-only token, the PR run's own cache scope                           |
| `screenshot-refresh.yml` (`workflow_dispatch`, input `pr`) | The default branch's `scripts/screenshot-refresh.mjs` only: finds that run for the PR's head, reads its artifact as data, commits the images, rewrites the table | A 1-hour repo token from `POST /github/token` (ADR-0043); the job token reads runs (`actions`) |

- **Why not render in the dispatched run.** A dispatched run is scoped to `main`: PR code there could write Actions cache entries that `main`'s workflows (the deploy's build cache among them) later restore. The first draft did that; both review agents caught it.
- **Token rule.** `TOKEN_POLICY` gains one fixed entry: `screenshot-refresh.yml` at `refs/heads/main` of `albernhagen/andy-intelligence`. A dispatch from another branch, or a PR's copy of the file, gets `403`. The token is contents and pull requests write on this repo, revoked when the job ends.
- **Which run counts.** The newest run of `ui-screenshots.yml` with event `pull_request`, this repo as its head repo, and the PR's current head commit; it must have finished. A passed run has no images: only the table is written. A failed run with no artifact (a spec failed for another reason) stops the refresh.
- **What it accepts.** Regular files named `[A-Za-z0-9._-]+.png` with a PNG signature; at most 400 files, 5 MB each, 100 MB in all. Anything else stops the run with nothing pushed.
- **What it pushes.** One commit on top of the head it read, to the PR's own branch, by a plain push: if the branch moved, the push is refused and nothing is forced. Only the screenshots folder of the PR head is checked out (sparse, symlinks off). Never to the default branch, a protected branch, or a fork.
- **Table.** Built from GitHub's compare of the base branch and the new head, written between the markers (`replaceSection`); skipped for a private repo.
- **Label trigger: no.** A `labeled` event runs the PR's copy of the workflow at a `refs/pull/…` ref, which the token rule refuses; `pull_request_target` is banned.

## Managed projects

Both parts are baseline actions (`platform/actions/ui-screenshots`, `platform/actions/screenshot-refresh`, ADR-0038). The token rule covers this repo only; a managed web UI gets the refresh when a ticket adds a rule for registered repos.

## Consequences

- Agents and Andy refresh screenshots with one dispatch after the screenshot check fails; the Mac is no longer needed for them.
- A failing screenshot check takes about twice as long: it renders a second time for the artifact.
- A second workflow on `main` can obtain a write token: risk R-AI-442.
- Not built here: a web UI button and MCP tool that start the refresh.
