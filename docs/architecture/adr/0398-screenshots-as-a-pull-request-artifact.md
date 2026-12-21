---
title: The screenshot report publishes a pull request artifact instead of a table in the description
status: proposed
date: 2026-12-21
amends: 0176 (where the before-and-after table lives and how its images are stored)
---

# 0398 — Screenshots as a pull request artifact

AI-970, after the AI-969 spike (PR 868). ADR-0176 had the screenshot report push each PR's changed screens to a `screenshots` branch and write a before-and-after table, linked by raw URL, into the PR description. The branch grows forever, the job needed a push token, and the table crowds the description that checks and the merge gate read.

## Decision Outcome

The report publishes the table as a GitHub pull request artifact named `before-and-after`, tied to the commit CI rendered. `gh pr-artifact publish --attach` (GitHub's extension, pinned to v0.5.1 and checked by SHA-256) uploads the images to GitHub's attachment storage. The description keeps one line between the existing `before-after` markers, linking the Artifacts tab and naming the artifact's number in a hidden comment. With no changed screen, the next run deletes that artifact by number and removes the line. Nothing is pushed to any branch. A publish or delete GitHub refuses is a warning: the run passes and the line says so.

## Probe (Actions, job `GITHUB_TOKEN`, PR 947, Dec 21)

- `PUT /repos/{o}/{r}/pulls/{n}/artifacts/{name}` with `type`, `body`, `commit_oid` works with `pull-requests: write`; the creator is `github-actions[bot]`.
- Body size: 1 MB and 3 MB accepted; 6 MB and 12 MB answered 503 "Artifact storage is temporarily unavailable"; 25 MB and 50 MB answered 422 "body exceeds the size limit". So the report keeps images out of the body.
- Image upload (`--attach`) works with the job token only with `contents: write` too ("attaching files requires write access to the repository" with `contents: read`). The body's local file names become `https://github.com/user-attachments/assets/...` URLs. At most 50 `--attach` per command, so at most 25 screens.
- An `embedded_html` body with a `<script>` is stored unchanged. Whether the tab runs it was not checked: the report publishes Markdown (`generic`) and needs no script.
- GET and DELETE by name don't work over REST (GET 404, DELETE 503); DELETE by number answers 204, then 404 once gone. The list defaults to the head commit's artifacts.

## Consequences

- Good: no storage branch, no push, smaller descriptions; private repos get a report too.
- Bad: a preview API (it may change; only users with the preview see the tab); a third-party binary runs beside a write token, held by the pinned checksum; `contents: write` stays; uploaded attachments are not deleted with the artifact. Risk: R-AI-970.
- The `screenshots` branch and old descriptions' tables stay as they are (out of scope).
