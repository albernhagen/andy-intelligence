---
title: "Epic breakdowns ask their open decisions; spend caps only where spend is automatic or risky"
status: accepted (Andy, 2026-12-03: "Spends need a limit only when automatic or risky in terms of cost"); extended to the project plan by 0195 and the brief draft by 0198; amended by 0298 (a start at a full slot queues)
date: 2026-12-03
amends: 0028 (which spend needs a cap), 0155 (breakdown questions; no drafts-per-epic cap)
---

# 0191 — Breakdowns ask; caps only on automatic or risky spend

AI-481: Epic breakdown asks Andy its open decisions as Needs-you questions. Andy, 2026-12-03: refinement should be question-driven, because questions get better agent work. MEDI-2's draft (9 tickets) asked nothing: the drafter picked defaults and listed them under "Open" in its summary, which Andy missed. On the cap: "Spends need a limit only when automatic or risky in terms of cost."

## Decision Outcome

| Topic            | Decision                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Questions        | A plan-epic draft may return up to 10 `questions` (question format: context, 2-5 options with consequences, a recommendation that is one option), each `required` or optional. The draft uses every recommendation, so it can be approved as is.                                                                                                                                                  |
| Where they go    | Asked as ordinary questions on the epic (required: urgency high; optional: low), so they show in Needs-you in the web UI and over MCP and are answered with the existing flow. `EpicBreakdown.questionIds` keeps them, in order (additive, default empty).                                                                                                                                        |
| Redraft          | Answering the last required question (or, with none required, the last question) starts one redraft as the person who answered. Its prompt carries the answers (settled) and the unanswered ones with the default used. The new draft replaces the waiting one.                                                                                                                                   |
| Late answers     | An answer given while a redraft runs (not in its prompt) carries that question, answered, into the new draft, so it shows and the next redraft uses it.                                                                                                                                                                                                                                           |
| By hand          | A waiting draft with an answer and no required question open may be redrafted from the Breakdown box ("Redraft with answers") or MCP `start_epic_breakdown`. Approve or send back withdraws the draft's open questions.                                                                                                                                                                           |
| Drafts per epic  | No cap (ADR-0155 had 3). Every draft is started by Andy: a click, or answering its questions. One draft in flight per epic, the agent-tasks-at-once dial, the cap across projects and the spend caps still bound spend.                                                                                                                                                                           |
| Which spend caps | Amends ADR-0028's "caps on everything that scales": a cap is needed where spend is **automatic** (a schedule, a loop, a retry, a webhook, anything that runs without a person's action each time) or **risky** (one action could cost a lot, or the public URL could drive it). Spend each run of which Andy starts by hand needs no cap of its own; the shared dials and spend caps still apply. |

### Consequences

- Good: open decisions reach Andy as answerable questions, not summary small print; answers flow into the tickets without another click.
- Good: Andy can redraft until the plan is right.
- Bad: an answer can start a paid agent task. It is the owner's action, and the dial and spend caps bound it.
