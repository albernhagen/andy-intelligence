---
title: Pending section changes keep the text they replace; stale review fixes drop on their own
status: proposed (AI-1289; accepted when Andy merges its PR)
date: 2026-12-27
amends: 0286 (pending changes gain `base` and `reason`), AI-778 (review fixes are pruned)
---

# 0614 — Pending section changes keep the text they replace

AI-1289. Weekly-review doc fixes (AI-778) were hard to review and went stale. A fix showed only the section's whole new text, with no reason, and it stayed pending after the section changed on the default branch, so sending it could overwrite newer text.

## Decision

- **Each pending section change stores `base`**: the section's default-branch text when it was saved or proposed (trimmed; null when empty; left out over the 20,000-character cap). A review fix also stores `reason`, its finding's title (one line, at most 300 characters, untrusted).
- **The page shows a fix as a line diff** from the section's current text to the change, with the reason above it. The full text is one press away. Changes saved before this have no `base` and open on the full text.
- **A review fix is dropped on its own** when a page read finds the section's text no longer matches its `base`, or the default branch already holds the fix, and when the next weekly review of that page doesn't propose it again (`settleReview`). Nothing is dropped while a docs PR is open. The next review proposes again from the current text.
- **An owner's, a chat's or a first-fill change is never dropped.** When it goes stale the page marks it "Out of date" (`pendingStale`), so Send never overwrites newer text without a warning.
- **A fix the default branch already holds is never stored.**

## Consequences

- One more GitHub file read per saved edit and per proposed fix (the file that backs the section). Page reads add nothing: they compare against the text they already read.
- A page read may write to the project (dropping stale review fixes), in the same way its docs PR check already does. It skips while a change is being saved.
- The inbox's proposed-doc-fixes row lists each section with its reason and links to that section.
