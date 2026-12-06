---
title: The registration baseline PR writes workflows and agent settings, so `finish` is not needed
status: proposed (accepted when merged; Andy merges: kept paths)
date: 2026-12-06
amends: 0142 (the registration PR no longer leaves workflows and agent settings out)
---

# 0213 — Registration PR writes workflows and agent settings

AI-563: The App's registration PR holds every baseline file, so finish is not needed (epic AI-532, design AI-552 option B).

## Context and Problem Statement

ADR-0142 left `.github/workflows/**` and `.claude/**` out of the App's first PR in a registered repo because the App had no `workflows` permission, so Andy ran `baseline.mjs finish` with his `gh` login before merging. Andy granted `workflows` on 2026-11-26 (ADR-0116) and ADR-0202 let update PRs write them, but left registration unchanged. No reason beyond that history was found: same source, same path rules (`baselineHeldPathAllowed`), same kept-path merge. One-click Add project needs the first PR to need no terminal.

## Considered Options

1. **The registration PR plans workflows and agent settings like any managed file** (`holdWorkflows: false`) when the installation has accepted `workflows`; held, with a link to accept it, otherwise.
2. **Keep `finish`.** One terminal step per new repo stays.

## Decision Outcome

Option 1.

| Topic      | Decision                                                                                                                                                                                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Writes     | Missing files only, workflows (top-level `.github/workflows/*.yml`) and `.claude/settings.json` included; a differing one is reported, never overwritten (unchanged from ADR-0142).                                                                                                 |
| Access     | Before planning, `CodeHost.appAccess` reads the installation's accepted permissions (one GET with the App's JWT). Without `workflows: write`, or if the read fails, they are held and the report links the installation page to accept it, then the update PR adds them (ADR-0202). |
| Merge      | Unchanged: the App never merges; `.github/**` and `**/.claude/settings.json` are kept paths (ADR-0124), so `mergeVerdict` refuses the PR to anyone but Andy.                                                                                                                        |
| Setup step | "Merge the baseline PR": links the open PR, no command; without `workflows` it says so and links the installation page.                                                                                                                                                             |
| Caps       | `MAX_BASELINE_FILES` 40 → 60 (a cloud-run, dev-and-prod registration is 38 files).                                                                                                                                                                                                  |
| CLI        | `finish` stays for registration PRs opened before this change.                                                                                                                                                                                                                      |

### Consequences

- Good: a new repo's baseline is one PR to review and merge, with no terminal.
- Bad: a bad commit on the source's `main` reaches a new repo's first PR. Same mitigation as ADR-0202: it passed this repo's checks and Andy's kept-path merge first, and the new repo's PR waits for Andy (R-AI-113).
