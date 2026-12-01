# Cost estimates

What unfinished work is likely to cost (AI-457), from what finished tickets of the same size (S, M, L) did cost. A calculation over stored totals ([cost per task](cost-per-task.md)): no model call, nothing stored.

| Term          | Meaning                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| Sample        | A Done ticket with a size and a known cost (paid plus subscription-equivalent dollars, at API prices)            |
| Range         | The 25th to 75th percentile of a size's samples, so one runaway ticket doesn't set it                            |
| Source        | This project's samples; with fewer than 3 of a size, every project you can read; still fewer than 3: no estimate |
| Remaining     | An epic's or milestone's unfinished tickets: each one's range less what it has spent (never below zero), summed  |
| Not estimated | Unfinished tickets with no size or no range: counted, never guessed                                              |

A roadmap row shows `~$6.40 to $14.90 to go`; its tooltip and the milestone page add how many tickets it covers and how many aren't estimated. A ticket shows `Estimate $1.20 to $3.40, from 12 finished M tickets in this project`.

**How to use:** Roadmap (milestone and epic rows); milestone page; ticket panel (under the cost line); MCP `roadmap` (`estimate` per milestone and epic, `estimates` per size) and `board` (`estimate` per card, `estimates`); `GET /api/projects/{id}/roadmap`, `GET /api/roadmap`
