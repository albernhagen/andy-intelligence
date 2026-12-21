---
title: "A PR's before-and-after screens are a pull request artifact, not a table on the screenshots branch"
status: proposed
date: 2026-12-21
amends: 0176 (the report publishes an artifact; nothing is pushed to the `screenshots` branch; the description keeps one link line)
---

# 0391 — Before and after as a pull request artifact

AI-970. Spike AI-969 (`docs/build-log/2026-12-20-pr-artifacts-spike.md`) found GitHub's pull request artifacts (public preview since Dec 15, 2026) can hold the screenshot report: a document on a PR's Artifacts tab, tied to a commit, as public as the PR, writable with **Pull requests: write**.

## Decision

- **What is published.** `scripts/screenshot-report.mjs` publishes one HTML (`embedded_html`) artifact named `before-and-after` per PR, tied to the PR's head commit, with `PUT /repos/{o}/{r}/pulls/{n}/artifacts/before-and-after` and the job's own token. A push replaces it (GitHub keeps each version).
- **Images inline.** Each before and after PNG is in the HTML as a `data:` URL. No image is pushed to a branch or uploaded anywhere else, so the report needs no `contents: write` and the `screenshots` branch gets no new commits. The page holds no script and no outside URL; every printed name is HTML-escaped.
- **Rejected: attachment upload (`gh pr-artifact publish --attach`).** It needs the `github/gh-pr-artifact` CLI extension installed in the job (third-party code beside a write token, not pinnable like an action) and a change to the baseline action; its 50-attachments-per-publish limit is also below the 60-screen cap. Inline images need neither.
- **Size cap.** The artifact holds at most 20 MB of base64 (`MAX_ARTIFACT_BYTES`). Screens past it, by name order, are left out and the page says how many. GitHub documents no body limit; the probe below measures it, and the cap moves to fit.
- **The description.** One line between the existing `<!-- before-after:start -->` markers links the PR's Artifacts tab, because the tab shows only for people who turned the preview on. An old table there is replaced by the line on the PR's next report.
- **No changed screen.** The report deletes the artifact (a 404 means there was none) and the line.
- **Private repos** now get a report too: no raw file URL is needed.
- **Unchanged from ADR-0176.** The trigger, the job's isolation from PR code, how the PR is found, the checks on the `screenshot-changes` files and caps (60 screens, 5 MB each, 100 MB in all), and that screenshots never fail a check.

## Before relying on it: the Actions probe

The build sandbox has no network, so these are unchecked: the REST body's field names (`type`, `title`, `body`, `commit_oid`, from the spike's notes), whether the job token may write artifacts, whether `data:` images render in an HTML artifact, the body size limit, and whether scripts run in HTML artifacts. `docs/runbooks/pr-artifact-probe.md` lists the steps; the results go in this PR's description.

## Kept paths (Andy)

`platform/actions/screenshot-report/action.yml` and `.github/workflows/screenshot-report.yml` are kept paths the build agent can't edit. The script already ignores `STORAGE_BRANCH`; Andy's follow-up drops that input, rewrites both descriptions, and narrows the job to `contents: read` (or none) with `pull-requests: write` and `actions: read`.

## Consequences

- No new commits on the `screenshots` branch; deleting it later loses only images in old PR descriptions (out of scope here).
- Reviewers without the preview see one line and a link instead of the images.
- An artifact is read by people only; checks that read the description are unaffected.
