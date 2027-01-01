---
title: Autopilot takes recommended answers on tickets within the project's Tolerance
status: proposed, amended by 0528, 0567 (superseded by 0778), 0663, 0669
date: 2026-12-22
amends: 0247 (Autopilot may answer questions and accept held assumptions), 0249 (largest auto-build size becomes the Tolerance's size)
---

# 0428 — Autopilot takes recommended answers on tickets within the project's Tolerance

AI-1015. On Dec 22 Andy's inbox held 103 held questions on 64 tickets and he asked whether Autopilot could answer the low-impact ones. Every ticket already has a Start score (size, risk, confidence) and every refine question a cost rating (`reversible`, `direction`, `scope`, `trust`, `spend`), so no new score is needed. Andy's answers on the ticket (Dec 21): fold the largest auto-build size into one Tolerance setting; default "Size up to M, low risk, medium confidence or better"; scope, trust and spend questions always wait for him.

## Decision Outcome

| What          | Decision                                                                                                                                                                                                                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setting       | Tolerance per project: `autoBuildMaxSize` (now its size part, null: any), `toleranceRisk` (default `low`), `toleranceConfidence` (default `medium`). New projects start at size M; existing projects keep their stored size.                                                                             |
| Rule          | A Backlog ticket flagged Needs-you whose open questions and held assumptions all have a recommendation and a cost of `reversible` or `direction`, and whose Start score is within the Tolerance, gets every recommendation taken (`accept_recommendation`). Unscored tickets and unrated questions wait. |
| Question cost | Questions now store their gap's `cost`; older questions without one wait (`no_cost_rating`).                                                                                                                                                                                                             |
| Cap           | Its own cap: 50 tickets a project per rolling 24 hours, 10 per pass, outside the shared 10. Once per flag.                                                                                                                                                                                               |
| Permissions   | The `autopilot` actor gains `answer_question` and `accept_assumption`. Answers are recorded `answeredVia: autopilot`.                                                                                                                                                                                    |
| Undo          | Reopens each answered question (`reopenQuestion`, new port method), returns accepted assumptions to held, moves the ticket back to Backlog with its flag; cancels a refine it started. Refused once a build started.                                                                                     |
| Chaining      | Accepting held assumptions as Autopilot runs the repair refine under Autopilot's own rule (caps apply), not Andy's Do all.                                                                                                                                                                               |
| Why you       | Items left for Andy name which part of the Tolerance or which cost kept them: `above_tolerance_size`, `above_tolerance_risk`, `below_tolerance_confidence`, `unscored`, `costly_answer`, `no_cost_rating`.                                                                                               |

### Consequences

- Good: questions about how to build a small, low-risk ticket stop reaching Andy; he sets one dial instead of answering each.
- Bad: a wrong recommendation now ships without a look. Bounded by the Tolerance, the cost rule (no scope, trust or spend answers), the Ready checklist and the merge gate, and Undo until the build starts.
- Risk: [R-AI-1015](../../security/risks/R-AI-1015.md).
