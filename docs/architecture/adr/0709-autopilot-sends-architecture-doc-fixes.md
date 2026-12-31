---
title: Autopilot sends the weekly review's Architecture doc fixes as a docs PR that only Andy merges
status: proposed; amended by 0729 (a fix that may hold private text is not sent)
date: 2026-12-30
amends: 0247 (a new Autopilot action and permission), 0286 (a docs PR sent without Andy's click)
---

# 0709 — Autopilot sends the weekly review's Architecture doc fixes as a docs PR that only Andy merges

AI-1415.

## Cause

The weekly review proposes corrected text for Product and Architecture sections that have drifted. The fixes wait as one inbox row per project until Andy presses Send, which opens a docs PR. Autopilot exists to press such buttons (ADR-0247), but these docs are what agents read as the source of truth, and Autopilot never changes what a project is for. Andy's rule (Dec 30): Architecture sections only; Product sections stay his.

## Decision

- **Act:** with Autopilot on and the project not paused, a pass sends the fixes when every pending doc change is the weekly review's and on an Architecture section other than Decisions. It logs `send_doc_fixes` with the PR and the sections. Fixes the default branch has outgrown are dropped first, as a page read drops them, and compared again with a fresh read just before the PR opens.
- **Andy merges:** the PR's branch is `docs/<project>-autopilot-…`. The merge check reads that prefix as always Andy's merge, whatever the merge mode, as it does for Improve PRs (ADR-0535). His own docs PRs still follow the merge mode.
- **Ask:** the whole row stays Andy's, with its "Why you" line, when a fix is on a Product section or on Decisions; when a change from Andy, a chat or the first fill is pending on either page; when the docs PR is open; when he undid an earlier fix to the section; when the same fix was sent and its PR closed unmerged; when a send of it didn't finish; or at a limit (10 actions a day, 5 docs PRs an hour).
- **Permission:** a new `send_review_fixes`. The `autopilot` actor gets it and not `edit_sections`.
- **Undo:** closes the docs PR and keeps the fixes pending. Refused once the PR merged, when someone else pushed to it, or while the PR is still being opened.
- **Unfinished sends:** `Project.docFixSend` is set to `sending` before the PR opens and cleared once every file is on it. A send that fails closes its PR and becomes `failed`, and its fixes are not tried again. If the close fails too, or the instance stops, a later check closes the partial PR after 10 minutes. If Andy merges a partial PR first, no pending change is cleared; the next page read drops the fixes that landed.
- **Data:** `Project.docFixesHeldUntil` keeps when the hourly cap frees, so the inbox can name that limit on every instance. The logged action gets `sections`.

## Rejected

- **Sending only the Architecture fixes while Andy has an unsent edit.** A docs PR holds every pending change, and its merge clears them all; a partial PR would clear his edit without merging it.
- **Letting the merge mode merge it.** On "Merge when green" agent text nobody read would become the source of truth.

## Consequences

- Good: Andy's one step is reading the diff and merging.
- Bad: one more PR a week per project with drift. While it is open, the next review's fixes for that project are skipped, as with any open docs PR.
- A fix to Constraints and quality bar also updates the brief's Architectural expectations in the same PR, as Andy's own send does.
- Managed projects get it with no change: the control plane runs Autopilot for every project with it on.
