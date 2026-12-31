---
title: Autopilot takes recommended answers whatever the ticket's score, except spend, trust, merge rules and goals
status: proposed (AI-1364; accepted when its PR merges); amended by 0716 (what cost `trust` means)
date: 2026-12-29
amends: 0428 (Autopilot takes recommended answers on tickets within the project's Tolerance)
---

# 0663 — Autopilot takes recommended answers whatever the ticket's score

AI-1364. In the week to Dec 29, not-ready tickets and questions were 115 of about 150 Needs-you rows (AI 50, MEDI 65). Most were held only because the ticket was above the Tolerance's risk or confidence, was unscored, or the question was rated `scope`. Andy took the recommendation every time we sampled (MEDI-186, the Dec 20 batch, Dec 22 "Accept all, and automate it"), and none of Autopilot's answers were undone.

## Decision Outcome

| What          | Decision                                                                                                                                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket scores | The ticket's size, risk and confidence, scored or not, no longer hold an answer. `toleranceHold` is removed, and so are the `above_tolerance_*` and `unscored` reasons.                                                                |
| Costs         | Taken: `reversible`, `direction` and now `scope`. Held: `spend` and `trust` (`costly_answer`), `facts` and answers that are a task for Andy (`facts_needed`), and no cost rating (`no_cost_rating`).                                   |
| Keyword guard | The existing guard (security, credentials, spend, merge rules, goals) gains `access` and `milestones`. With `scope` taken, it is what keeps a goal or milestone change with Andy.                                                      |
| Unrated       | Questions with no cost rating still wait. Only refine sets a cost, so a question an agent asks through MCP or the ask route is never answered on its own (ADR-0570). "Unscored" in AI-1364 means the ticket's score, not this.         |
| Tolerance     | Its size part still limits auto-build, and is the only part the weekly Tolerance check lowers (stopping at S). Risk and confidence stay stored and shown but gate nothing and are never lowered; removing the settings is a follow-up. |
| Unchanged     | The `answersPerDay` cap, once per flag, Undo, the log format, epic breakdowns.                                                                                                                                                         |

### Consequences

- Good: held questions and not-ready tickets stop reaching Andy when he would only press the recommendation.
- Bad: a wrong recommendation on a high-risk or scope-changing ticket now goes ahead without a look. Bounded by the spend, trust and keyword holds, the Ready checklist, every run and spend cap, the merge gate with its protected paths, and Undo until the build starts.
- Risk: [R-AI-1015](../../security/risks/R-AI-1015.md).
