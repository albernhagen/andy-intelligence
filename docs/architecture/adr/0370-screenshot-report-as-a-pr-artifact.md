---
title: "The screenshot report publishes a Before and after pull request artifact, not a table and a storage branch"
status: proposed (accepted when Andy merges AI-970's PR; Andy merges: kept paths)
date: 2026-12-21
amends: 0176 (images go to GitHub's attachment storage through a pull request artifact; nothing is pushed to the `screenshots` branch; the description keeps one link line)
---

# 0370 — The screenshot report publishes a Before and after pull request artifact

AI-970, from the AI-969 spike (`docs/build-log/2026-12-20-pr-artifacts-spike.md`). GitHub pull request artifacts (public preview since 2026-12-15) put Markdown or HTML documents on a PR's Artifacts tab, each optionally tied to a commit. Images attached to one go to GitHub's attachment storage, as in issue comments.

## Context

ADR-0176 stored each changed screen's before and after PNG on the unprotected `screenshots` branch, because a PR description can only show an image that has a URL, and wrote a before-and-after table into the description. That needs `contents: write` to push, a branch that grows until deleted, and a description that carries up to 60 image rows.

## Decision

- **Where the screens go.** `scripts/screenshot-report.mjs` publishes one pull request artifact named `before-and-after`, tied to the PR's head commit, with `gh pr-artifact publish --attach` (the `github/gh-pr-artifact` CLI extension). Its Markdown holds the same table as before; each image is attached under the name `before-<screen>` or `after-<screen>`. A later push replaces it by name; GitHub keeps each version.
- **The description** keeps one line between the old markers, linking to `https://github.com/<owner>/<repo>/pull/<n>/artifacts`. The Artifacts tab is a per-user preview, so the line says so; an old table between the markers is replaced by the line.
- **No changed screen:** the report deletes the artifact by name (`DELETE repos/<owner>/<repo>/pulls/<n>/artifacts/before-and-after`; a 404 is fine) and removes the line.
- **Nothing is pushed.** The storage branch code, the protected-branch check and the `STORAGE_BRANCH` input's use are gone. The `screenshots` branch and old descriptions that link to it are left as they are.
- **Cap.** One publish takes at most 50 attachments. A changed screen needs two, a new screen one. The report shows the first screens by name that fit and says how many were left out; the description line counts them all. What it reads stays capped as in ADR-0176 (60 screens, 5 MB each, 100 MB in all).
- **Private repos** now get a report too: attachments don't need a public raw URL.
- **Unchanged:** what the report accepts from the PR's run, how it finds the PR, that no PR code runs with the write token, and that screenshots never fail a check.

## Not yet verified

The spike could not run three probes in Actions; they are the first thing the first live run shows, recorded on AI-970: the artifact body size limit, whether the job's `GITHUB_TOKEN` can upload attachments (the extension's docs say `contents: write` and `pull-requests: write`, which the job holds), and whether `embedded_html` artifacts run scripts (this report publishes Markdown only, so it doesn't depend on that). The `gh pr-artifact publish` flags the script passes (`--repo`, `--pr`, `--name`, `--commit`, `--file`, `--attach`) are in one function, `publishArgs`, to correct if the extension names them differently.

## Kept-path follow-up (Andy)

`platform/actions/screenshot-report/action.yml` and `.github/workflows/screenshot-report.yml` are kept paths a build agent can't edit. Until Andy changes them, a run with changed screens fails with "gh pr-artifact is not installed". They need: a step installing `github/gh-pr-artifact` pinned to a commit (`gh extension install github/gh-pr-artifact --pin <sha>`); the `storage-branch` input and `STORAGE_BRANCH` env removed; descriptions and comments that mention the `screenshots` branch updated. The job keeps `contents: write` (attachment upload) and `pull-requests: write`.

## Managed projects

Same baseline action (ADR-0038). A managed project gets the change with the action; it needs no branch.

## Consequences

- No more pushes or branch growth; the description stays short.
- The images are as public as the PR (GitHub's attachment storage), as before.
- The report now depends on a preview API and a third-party CLI extension that runs with the job's write token: risk R-AI-970.
- Reviewers who haven't turned the preview on see only the link line.
