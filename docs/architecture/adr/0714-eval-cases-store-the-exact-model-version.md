---
title: Eval cases store the exact model version
status: proposed (AI-1422; accepted when its PR merges)
date: 2026-12-31
---

# 0714 — Eval cases store the exact model version

AI-1422. An eval case stored only its route's model family, such as `opus`, so a result didn't say which version it graded. An alias can move to a new version between two runs (ADR-0284).

## Decision

- **Each case in an eval run stores `modelVersion`**, copied from its agent task's `Run.modelVersion` (ADR-0692) when the task ends. The Evals panel and MCP `task_evals` show it.
- **`model` keeps the family name, and baselines still match on it.** A run on a new version is compared with main's last run on the previous one, which is what an eval after a version change is for.
- **It is null until the task ends, and on records from before this.** The schema version stays the same and nothing is migrated.

## Not chosen

- **Reading the version from each agent task when runs are listed:** no stored copy, but one more read for every case of every listed run.
- **Matching baselines on the exact version:** the first run after a version change would have nothing to compare with.
