---
title: Autopilot reads the state of a PR a question names
status: proposed (AI-1431; accepted when its PR merges)
date: 2026-12-30
amends: 0691 (ticket-order questions recognised by what they leave out)
---

# 0701 — Autopilot reads the state of a PR a question names

AI-1431. After ADR-0691 deployed, two MEDI questions about one open PR still reached Andy as `facts`: "Has PR #628 merged or been dropped?" (MEDI-536) and "Should this ticket wait until PR #628 merges, given that the code … is not on main yet?" (MEDI-535). The platform can read a PR's state from GitHub, and the merge-policy word "main" caught a sentence that only said where code is.

## Decision Outcome

| What      | Decision                                                                                                                                                                                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR state  | The Autopilot answers pass reads the state of each PR the question or its answer names ("PR #N", "PR N" or "#N") in the project's first repo: at most 10 reads a pass (ADR-0191), each PR once. A read that fails or is past the cap counts as unknown.                                                                                                             |
| Lifts     | When every named PR is open or merged, a question whose merge clauses each either order work or ask or state the PR's state ("has", "is", "was", "did", "will") is ticket order, and an answer that waits for it or builds after it ("build this after it") is taken even if rated `facts`. No merge-policy word may appear, and the question may ask nothing else. |
| Holds     | A question naming a PR that was closed without merging waits for Andy (`facts_needed`), even when the ADR-0691 wait rule would take it: waiting for it may never end.                                                                                                                                                                                               |
| "main"    | Only "to", "into" or "onto" main, master or the default branch is a merge-policy word; "not on main yet" is not.                                                                                                                                                                                                                                                    |
| Unchanged | Spend, trust, the keyword guards, tasks for Andy, caps, Undo. The inbox's "Why you" reads text only, so a question the pass would lift after a read still shows `facts` there until the pass takes it.                                                                                                                                                              |

### Consequences

- Good: questions about a named PR's state clear without Andy, and a dropped PR's dependants stop waiting silently.
- Bad: up to 10 more GitHub reads per Autopilot pass for projects with such questions.
- Risk: [R-AI-1015](../../security/risks/R-AI-1015.md). A PR's state is read from GitHub with the App's token; nothing is written.
