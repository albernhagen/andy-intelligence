---
title: The tolerance limits review recommends limit changes; a limit changes only on Andy's accept
status: superseded by 0778 (Tolerance guard and its review removed, AI-1543); was proposed
date: 2026-12-25
amends: 0567 (its lines become starting limits a project can change)
---

# 0587 — The tolerance limits review recommends limit changes; a limit changes only on Andy's accept

AI-1250. The weekly outcome guard's lines (ADR-0567) were a starting guess. Andy accepted them on condition that they are measured and improved. The review reads the weekly outcome numbers Insights already computes (AI-1067) and the guard's own drops, and recommends per limit.

## Decision Outcome

| What       | Decision                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Window     | The last 12 finished UTC weeks of every project the caller can read (the dashboard's 20-project cap). A number with no value, including a partial or capped read, counts as no value, never as within the limit.                                                                                                                                                    |
| Enough     | At least 8 project-weeks with a value; below that the limit shows how much it has and needs, and no recommendation.                                                                                                                                                                                                                                                 |
| Rule       | Andy restored more than half the drops a limit caused: change it to the worst value among the restored weeks (rounded outward), so those weeks would have stayed within it. Otherwise keep it. It never proposes a tighter limit.                                                                                                                                   |
| Data model | `Project.toleranceDropLog`: each lowering's week, crossed numbers, `restored` and `first` (it opened a row; Restore marks it and the later ones), last 26. `Project.outcomeLimits`: the changed limits, partial; a missing one is the starting limit. Both additive, never settings.                                                                                |
| Accept     | One limit, on every covered project whose limit is tighter (a looser one is left alone, never tightened), refused when the review is partial (capped), only if the caller holds `change_project_settings` on each (checked before any write), and only when the value equals a fresh review's recommendation. Each project write is atomic against its read limits. |
| Not stored | No second store of weekly numbers: the review is computed on read from the dashboard reader.                                                                                                                                                                                                                                                                        |

### Consequences

- Good: the limits change from evidence Andy can see, one click each, and never on their own.
- Bad: limits live per project, so one accept writes up to 20 projects; a failure part way leaves some changed, and a retry finishes it (the review shows "differs by project" meanwhile).
- Risk: [R-AI-1250](../../security/risks/R-AI-1250.md).
