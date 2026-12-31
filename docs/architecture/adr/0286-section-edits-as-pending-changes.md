---
title: Section edits are held as pending changes in the control plane and sent as one App docs PR
status: proposed; amended by 0709 (Autopilot may send weekly-review Architecture fixes; Andy merges that PR in every merge mode)
date: 2026-12-11
---

# 0286 — Section edits as pending changes, sent as one docs PR

AI-740, epic AI-737. Builds on ADR-0272: the repo stays the source of truth for product and architecture sections; the control plane now also holds the owner's unsent edits.

## Context

Andy edits a section in place on the Product or Architecture page. Opening a PR per save would flood the repo, and the brief's rule (refuse an edit while a brief PR is open) blocks a second edit for no reason.

## Decision Outcome

- A saved edit is a **pending change** stored on the project (`Project.pendingSectionChanges`: section, backing path, markdown, source, when). One per section; a later save replaces it. Source is `owner`, `chat`, `merged_pr` or `review`, so later writers (AI-774, AI-778) reuse the store.
- **Send** opens one docs PR from the App on a `docs/<project>-…` branch, holding every pending change; the project records it (`Project.docsPullRequest`). One open docs PR per project. While it is open, a later save or discard is committed on its branch (`CodeHost.commitDocs`: markdown under `docs/` only, `docs/` branches only); discarding the last change closes it.
- The PR merges by the project's merge mode; a file on a kept path (ADR-0124) waits for Andy, and the page says so with the PR's link.
- When the PR merges, its pending changes clear and their sections are confirmed by Andy at the merge time; closed unmerged, the changes stay pending. The check runs before a page read, at most once a minute per project, and before every write.
- Owner only (`edit_sections`). Caps: 20,000 characters per section, 100,000 for all pending changes (one PR), 5 docs PRs an hour per instance.

## Consequences

- New trust boundary: the owner's text is stored in the control plane and written into the repo by the App, where agents read it as context. It is reviewed in a PR before it reaches the default branch. See `docs/security/sections.md` and R-AI-740.
- The brief's `brief_pr_open` hold does not apply to these files; the Brief page keeps its own flow.
