---
title: The control plane App applies the baseline GitHub settings to every managed repo on each CLI release, with the administration permission and a write allowlist
status: accepted
date: 2026-12-01
---

# 0173 — The App applies baseline settings on release

AI-429: App applies baseline GitHub settings to every managed repo on release. Andy chose "App applies, admin permission" on 2026-12-01, over drift detection with a web prompt, a scheduled workflow holding an admin token, or keeping `apply` manual.

## Context and Problem Statement

The baseline's GitHub settings (rulesets, security toggles, Actions permissions, labels) were applied only by `apply` under Andy's admin `gh` login (ADR-0038). A release that changed them (AI-416 split the tag ruleset, for example) meant running `apply` once per managed repo. The App had no administration permission, so the control plane could only read and report them (AI-113).

## Decision Outcome

| Topic   | Decision                                                                                                                                                                                                                                                                                      |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger | The merge webhook, once that merge's release tag exists at its merge commit (ADR-0168), after the sync and merge queue steps. A redelivery re-runs it; `applySections` writes only what drifts.                                                                                               |
| Config  | `platform/baseline/github/*.json` read from the source repo at that merge commit, through `configFor` like `apply` (managed repos drop source-only checks).                                                                                                                                   |
| Repos   | Every registered project repo except andy-intelligence, at most 10 per release side by side, within 25 s (Cloud Run's 60 s request; ADR-0028). The rest, and any repo not finished, are named on one Needs-you ticket per project with the `apply` commands; none is added while one is open. |
| Write   | `CodeHost.writeRepoSetting`, only what `assertSettingWrite` allows: repo PATCH (never name, owner, archived, visibility, default branch), security toggles, code scanning setup, Actions permissions, labels, ruleset create and replace. No deletes of rulesets or the repo.                 |
| Grant   | The App asks for `administration`, `issues` and `security_events` write (`APP_PERMISSIONS`; runbook `github-app.md` §8). CI repo tokens stay contents and pull requests only.                                                                                                                 |
| Source  | andy-intelligence keeps its settings under Andy's `apply`: the App never edits the rules that guard its own merges and tags.                                                                                                                                                                  |

### Consequences

- Good: a release that changes settings reaches every managed repo with no step from Andy; drift from hand edits is undone on the next release.
- Bad: the App's key now carries repo administration on managed repos. Code limits the writes, but a stolen key outside this code could change rulesets or delete a repo (R-AI-429).
- Before the grant is accepted, each repo reports 403 and its project gets one Needs-you ticket; nothing else changes.
- The delivery can outlast GitHub's 10 s webhook timeout and show as timed out there; the work still finishes, and nothing else waits on it.
