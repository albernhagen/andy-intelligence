---
title: The App opens baseline update PRs that overwrite differing managed files; workflows and agent settings stay the CLI's
status: accepted (Andy, 2026-12-03: update PRs may overwrite differing managed files); amended by 0202 (update PRs write workflows and agent settings, and open on their own)
date: 2026-12-03
---

# 0192 — Baseline update PR from the App

AI-496: Show baseline version and drift per project, with an update PR button. Amends ADR-0142 for update PRs only.

## Context and Problem Statement

A managed repo's baseline was updated only by the CLI (`files`, Andy's `gh` login), one repo at a time, and the web app showed no version or drift. ADR-0142's registration PR writes only missing files: a differing file is listed, never written. An update has to change files that differ, or it updates nothing.

## Considered Options

1. **Update PR writes missing files and overwrites differing managed files; seeds only added; workflows and agent settings left for the CLI.**
2. **Update PR writes only missing files and the record** (ADR-0142 as is). Most of an update stays the CLI's.
3. **Show drift only**, no button.

## Decision Outcome

Option 1.

| Topic  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drift  | Each repo's files against the baseline rendered from the source's manifest at `main`'s tip, by `planBaselinePr` (the registration plan). A new manifest entry is checked with no code change. Pin SHAs are ignored; a record naming an older commit is `behind`, not drift.                                                                                                                                                                               |
| Writes | Owner only (`update_baseline`), on a press of Open update PR or MCP `open_baseline_update`. One commit on a new `baseline/update-<sha7>` branch: missing managed files, lines and seeds; managed files that differ, overwritten (managed files are kept identical to the baseline by definition, ADR-0038); `.andy/baseline.json` at the new version. Never a seed that exists, `.github/workflows/**` or `.claude/**` (`BaselineProposal` refuses them). |
| Merge  | The App never merges: the PR goes through the project's merge mode like any other. A branch that exists refuses a second PR for that version.                                                                                                                                                                                                                                                                                                             |
| Rest   | The PR description and the settings page give `files <repo> --ref <sha>` for workflows and agent settings.                                                                                                                                                                                                                                                                                                                                                |
| Caps   | At most 5 repos per read; 60 source and 40 repo reads per repo; reads cached 5 min per repo (refresh at most every 10 s), and unchanged source and repo tips reuse the plan with 3 calls (ADR-0028).                                                                                                                                                                                                                                                      |

### Consequences

- Good: a managed repo's non-workflow baseline files update from the web in one press; drift is visible per repo.
- Bad: a PR can now replace a managed file a project edited by hand. Mitigated by review: the PR lists each file, and the project's merge mode decides who merges (R-AI-496).
