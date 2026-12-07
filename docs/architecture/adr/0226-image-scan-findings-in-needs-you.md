---
title: Main's image scan findings reach Needs-you through its scan artifact
status: proposed (accepted when AI-618's PR merges)
date: 2026-12-07
amends: 0193 (Needs-you security alerts gain a second source)
---

# 0226 — Main's image scan findings reach Needs-you through its scan artifact

AI-618. Since AI-617, main's and the weekly image scan report fixable high/critical findings as warnings and pass, so they showed only on main's workflow run.

## Decision

- **Main's scan writes its findings** into the list it already uploads for PRs (`image-scan-packages`, `image-packages.json`: `findings`, at most 200).
- **The control plane reads the newest unexpired list from a default-branch run of the repo itself** (never a PR's or fork's), with the App's existing Actions grant, beside Dependabot's alerts (ADR-0193): same reader, caps and cache; the zip is downloaded again only when its artifact changes.
- **Findings join the security alert rows** with `source: "image-scan"`: one row per repo and package, linking the scan run, saying how to fix it in the image; a fix starts a capped bump ticket "(image security)" (ADR-0201). A repo whose artifacts can't be read shows "Image scan not checked" with the step.
- **Managed projects:** the same action (baseline) and control plane; nothing to set up.

## Considered options

| Option                                  | Result                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------- |
| **Read main's scan artifact (chosen)**  | No new grant; works on private repos without code scanning                |
| SARIF to code scanning, read its alerts | New App grant and `security-events: write` in CI; private repos need GHAS |

## Consequences

- Good: a new advisory on main's image shows up in Needs-you and starts its bump, on every project.
- Bad: findings refresh only when main's scan runs (each push to main, weekly); a list older than 30 days expires and the rows go. Risk: [R-AI-618](../../security/risks/R-AI-618.md).
