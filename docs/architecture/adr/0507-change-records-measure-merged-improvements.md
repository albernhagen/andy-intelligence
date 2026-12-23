---
title: "Change records measure whether a merged improvement helped"
status: accepted
date: 2026-12-23
---

# 0507 — Change records measure whether a merged improvement helped

AI-941, step 1 of epic AI-938. Nothing checked whether an accepted config proposal or a platform fix made things better.

## Decision Outcome

- A new stored entity, the change record, kept under the source's project (`projects/{id}/changeRecords`, server-only), one per source (`config-<changeId>`, `fix-<ticketId>`). It holds the measured project, the source, the targeted signal (a finding kind, an agent-task cause or a platform failure signature) and two windows of counts: 14 days before the merge and, later, 14 days after it.
- It is written when the source's PR merges into its default branch (the GitHub webhook), and the verdict is set by a pass that runs on merges, at most hourly per instance and 5 records a pass. The rule is plain thresholds in domain code (`changeVerdict`): at least 5 PRs or tasks a side, else extend once, then "not enough data"; a 25% relative drop is "helped", a 25% rise "worse".
- A platform fix ticket lives in the platform project but measures the project it names. Reads show a record only when the caller can read both projects.
- No model call, no automatic revert or follow-up on a verdict, no dashboard metric targets.
