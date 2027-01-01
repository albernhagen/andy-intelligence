---
title: Only Andy changes the Tolerance; the weekly guard and its review are removed
status: proposed (AI-1543; accepted when its PR merges)
date: 2027-01-01
supersedes: 0567 (the Tolerance drops on weekly outcomes), 0587 (the tolerance limits review)
amends: 0669 (its rules for a drop and Restore no longer apply)
---

# 0778 — Only Andy changes the Tolerance; the weekly guard and its review are removed

AI-1543. The Tolerance is the largest ticket size that builds without Andy. Since ADR-0567 a weekly check lowered it one size when an outcome number crossed its line, and ADR-0587 added a review of those lines. Both are on the list of parts to remove to shrink the platform (`docs/spikes/AI-1510.md`, row 10). Andy picked that list, set A, on Dec 31 (AI-1532).

## Decision Outcome

| What           | Decision                                                                                                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Removed        | The weekly check, the Restore button and its route, the limits review on Insights, its two routes, and MCP `tolerance_review` and `accept_tolerance_limit`.                                                           |
| Kept           | The Tolerance setting, in Settings → Automation and MCP `set_setting` `autoBuildMaxSize`. The weekly outcome numbers still show on Insights; they no longer change anything.                                          |
| Data model     | `Project` loses `toleranceDrop`, `toleranceDropLog` and `outcomeLimits`. No migration: a stored project that holds them loads without them.                                                                           |
| Lowered before | A project the guard lowered keeps its current Tolerance. Andy raises it in Settings if he wants.                                                                                                                      |
| Old rows       | `tolerance_lowered` stays in the list of Needs-you causes so stored flags and history still load. An open row's button is Move to Done. Autopilot no longer closes these rows; there is at most one open per project. |

### Consequences

- Good: fewer moving parts, and the Tolerance is always what Andy last set.
- Bad: when a project's results get worse, nothing holds more work for Andy until he lowers the Tolerance himself. This applies to every managed project, MEDI included.
