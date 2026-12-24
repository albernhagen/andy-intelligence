---
title: Review findings on unchanged platform files don't hold a managed project's PR
status: proposed (accepted when Andy merges AI-684's PR)
date: 2026-12-24
amends: 0026 (what fails the adversarial check), 0025 (what fails the security check), 0214 (a new source of platform feedback)
---

# 0562 — Review findings on unchanged platform files don't hold a managed project's PR

AI-684. A managed repo carries platform-managed files (the baseline manifest's `managed` list: workflows, `scripts/eslint-split.mjs`, lint config …) compared byte for byte with the platform's copy. Its agents can't fix a review finding there: the next platform files update would overwrite the edit. So a finding on such a file held every PR in that repo, and fed its config proposals. Andy approved the fix on Dec 24.

## Decision Outcome

In a managed repo (any repo but the manifest's `source`), a review finding whose `file` is on the manifest's `managed` list and which the PR didn't change (not among its changed paths, either name of a rename) is a **platform finding**, unless it is a critical or high security finding (those always count: the reviewer read the untrusted diff, so a real vulnerability must never pass by being pinned on an unchanged file):

- **Review gate** (`scripts/review-gate.mjs`, rule in `scripts/review-platform.mjs`): the finish action passes the pinned baseline's manifest and the PR's changed paths (`git diff HEAD^1 HEAD` of the checked-out merge commit). Platform findings are listed apart under "Platform findings" with a `platform <severity>` cell, so deferral and fix tasks never count them, and they don't fail the check. No changed-path list, or the platform's own repo: every finding counts as before.
- **Merge verdict**: the control plane marks the same findings itself when it records a verdict (its own read of the PR's files with the App, one read and only when a finding names a platform file; a failed read marks none). Never from the workflow's body: the report's strict schema refuses a `platform` field. `openFindingsOn` and the PR evidence counts skip marked findings.
- **Platform feedback**: each marked verdict files one bug "Platform feedback from <KEY>: review finding on <file> (<kind>)" in project AI, with system text and the PR link only. None while one with that title is open; at most 3 per managed project per 24 hours.

### Consequences

- Good: a managed PR is held only for what its agents can fix; the platform hears about its own files once per file and kind.
- Bad: a real problem in a platform file merges in the managed repo, as it already sits on its main; the AI ticket is the fix. A finding naming a platform file for a problem the PR caused elsewhere could pass; the reviewer names the file where the problem is, and the PR's own files still count.
- One in, one out: no new screen, setting or Needs-you reason; a ticket filer reusing the platform feedback naming.
