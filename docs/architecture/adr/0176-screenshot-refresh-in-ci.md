---
title: "Screenshot refresh in CI: a dispatched workflow renders a PR's screenshots and pushes them with a repo token"
status: proposed
date: 2026-12-01
amends: 0043 (a second fixed workflow may get a repo token), 0153 (CI can write the before-and-after table)
---

# 0176 — Screenshot refresh in CI

AI-442: Screenshot refresh in CI. Andy, 2026-12-01, on the gap review's item 1 ("a label that regenerates the PNGs and the table in CI, so your Mac is never needed"): "should all be done".

## Context

Stored screenshots (`apps/web/e2e/__screenshots__/*.png`, ADR-0059: Visual checks) must be rendered in CI's Playwright image; `pnpm --filter @andy/web screenshots:update` does that in Docker. Cloud sessions and Actions agents have no Docker, so every UI PR borrowed Andy's Mac for the images and for the before-and-after table (ADR-0153). A push made with a job's own `GITHUB_TOKEN` starts no workflows, so a bot commit made that way would leave the PR's required checks unrun.

## Decision

A workflow started by hand or by API, `screenshot-refresh.yml` (`workflow_dispatch`, input `pr`), in three jobs:

| Job       | Runs                                                                                                                            | Holds                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `pr`      | Reads the PR (open, same repo) and the Playwright image `ui-screenshots.yml` pins                                               | Read-only job token                                      |
| `render`  | The PR head's code in that image: `playwright test --update-snapshots`; uploads the stored images as an artifact                | Read-only job token; no secret, no OIDC token            |
| `publish` | The default branch's `scripts/screenshot-refresh.mjs` only: checks the files, commits the changed ones, rewrites the PR's table | A 1-hour repo token from `POST /github/token` (ADR-0043) |

- **Token rule.** `TOKEN_POLICY` gains one fixed entry: `screenshot-refresh.yml` at `refs/heads/main` of `albernhagen/andy-intelligence`. A dispatch from another branch, or a PR's copy of the file, gets `403`. The token is contents and pull requests write on this repo, revoked when the job ends.
- **What `publish` accepts.** Regular files named `[A-Za-z0-9._-]+.png` with a PNG signature; at most 400 files, 5 MB each, 100 MB in all. Anything else stops the run with nothing pushed.
- **What it pushes.** One commit on top of the head the render used, to the PR's own branch, by a plain push: if the branch moved, the push is refused and nothing is forced. Only the screenshots folder of the PR head is checked out (sparse, symlinks off); none of the PR's code runs in this job. Never to the default branch, never to a fork.
- **Table.** Built from GitHub's compare of the base branch and the new head, written between the markers (`replaceSection`); skipped for a private repo.
- **Label trigger: no.** A `labeled` event runs the PR's copy of the workflow at a `refs/pull/…` ref, which the token rule refuses; `pull_request_target` is banned.

## Managed projects

The two halves are baseline actions (`platform/actions/screenshot-refresh-render`, `-publish`, ADR-0038). The token rule covers this repo only; a managed web UI gets the refresh when a ticket adds a rule for registered repos.

## Consequences

- Agents and Andy refresh screenshots with one dispatch; the Mac is no longer needed for them.
- A second workflow on `main` can obtain a write token: risk R-AI-442.
- A PR that bumps Playwright renders in the old image until it merges; refresh after the bump lands.
- Not built here: a web UI button and MCP tool that start the refresh.
