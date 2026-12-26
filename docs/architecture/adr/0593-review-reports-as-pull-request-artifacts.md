---
title: Review agents publish their full report as a pull request artifact; the comment keeps the verdict
status: proposed (accepted when Andy merges AI-972's PR)
date: 2026-12-25
amends: 0037 (what the review's sticky comment holds)
---

# 0593 — Review reports as pull request artifacts

AI-972, after the AI-969 spike and the AI-970 publish probe (ADR-0398). The adversarial and security reviews wrote everything into one sticky PR comment: the summary, every finding cut to 500 characters on one line, platform findings, resolved findings and usage. Each push overwrote it, so earlier heads' reports were lost, and long reviews crowded the PR's conversation.

## Decision Outcome

After a completed review, `agent-review-finish` publishes the full report (summary, every finding with its whole multi-line text and kind, platform findings, resolved findings, usage) as the PR's `adversarial-review` or `security-review` pull request artifact, tied to the reviewed head (`PUT /repos/{o}/{r}/pulls/{n}/artifacts/{name}`, `type: generic`, the job's existing `pull-requests: write` token). `scripts/review-report.mjs` builds and publishes it.

The sticky comment keeps the verdict, the counts, a link line to the Artifacts tab, the table of findings that fail the check, and a footer. The other findings, platform findings and resolved findings stay in the comment, folded in `<details>`, so every row is still there for the readers of the comment: fix runs (ADR-0293), deferral (ADR-0481), the next incremental review and Needs-you notes. The summary and usage live only in the report.

A publish GitHub refuses is a line in the comment ("Full report not published (why); every finding is in this comment") and never changes the check. Modes with no completed review (skipped, not reviewed, carried, deferred, fork) publish nothing.

## Consequences

- Good: one report per reviewed head that later pushes don't overwrite; full finding text; a shorter conversation. Managed projects get it through the same pinned action, with no permission change.
- Bad: a preview API (only users with the preview see the tab; it may change or 503). Report text is agent-written from an untrusted diff and as public as the repo; it is escaped like the comment (no HTML, mentions or fences), each field capped at 20,000 characters and the body at 1 MB. Risk: R-AI-972.
- The comment does not shrink as much as it could: dropping folded rows would change what fix runs and the incremental reviewer read. Reading the artifact instead is a later change.
