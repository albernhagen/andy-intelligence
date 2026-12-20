---
title: "A project plan asks its open decisions as questions stored on the plan; the last required answer redrafts it"
status: "superseded by 0344 (project plan questions removed, AI-961); was proposed"
date: 2026-12-03
amends: 0191 (its question model, extended to the project plan), 0179 (a plan chat turn may run on an answer)
---

# 0195 — Project plan questions

AI-486: Project plan drafting asks required/optional questions and redrafts with answers. Andy, 2026-12-03 (AI-481 thread): the question model ADR-0191 gave the epic breakdown should apply to the brief and the plan too. This ADR covers the plan; the brief follows in AI-502.

## Context

ADR-0191 asks a breakdown's open decisions as ordinary questions on the epic ticket. A project plan has no ticket: it is stored on the project until Andy approves it (AI-108), and its epics exist only after approval. Questions in the store need a `ticketId`.

## Decision Outcome

| Topic             | Decision                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Questions         | A plan draft (plan-project task, plan chat's `propose_plan`, or `submit_project_plan`) may hold up to 10 `questions` in ADR-0191's format (`DraftQuestion`: required or optional, context, 2-5 options with consequences, a recommendation that is one option). The plan uses every recommendation.                                         |
| Where they live   | On the plan (`ProjectPlanProposal.questions`), with Andy's answers beside them (`ProjectPlan.answers`: question index, answer, who, when). Additive, default empty. Not ticket questions: there is no ticket, and making `Question.ticketId` optional would touch every reader of questions.                                                |
| Needs-you         | The waiting plan already counts once in Needs-you; its card (inbox, settings, the setup path's approve step) shows the questions, marked Required or Optional, answerable in place. MCP: `list_needs_me` returns them with the plan.                                                                                                        |
| Answer            | `POST …/plan/answers` and MCP `answer_plan_question`, owner only (`decide_plan`), while the plan is `proposed`, naming the plan's `proposedAt` as read (`draftedAt`): after a redraft a stale click is refused, not stored on the new plan's question at that index. Answering again replaces the answer.                                   |
| Redraft           | ADR-0191's rule: answering the last required question (or, with none required, the last one) redrafts at once, as the one who answered: a plan chat turn when chat is on (seconds, ADR-0179), else a plan-project agent task. The prompt carries the previous plan and the answers (settled) and the unanswered ones with the default used. |
| By hand           | With an answer and no required question open: "Redraft with answers" (`POST …/plan/redraft`, MCP `redraft_project_plan`). A redraft that fails or is refused leaves the answers, so this can try again.                                                                                                                                     |
| Late answers      | An answer given after the redraft started (so not in its prompt) moves into the new plan with its question, answered.                                                                                                                                                                                                                       |
| Replacing a draft | A waiting plan with an answer and no required question open may be replaced by a new proposal (task, chat or submit); otherwise one still waits, as before.                                                                                                                                                                                 |
| Caps              | ADR-0191: no cap of its own, every redraft is Andy's action. The chat's per-conversation caps (20 messages, $5) and the task's dial, global cap and spend caps still bound it; a chat at its cap falls back to the task.                                                                                                                    |

### Consequences

- Good: the plan's open decisions reach Andy as answerable questions, not an "Open" list in the summary.
- Good: the same components and rules serve the brief next (AI-502).
- Bad: a plan's questions don't appear in the ticket inbox's question count or keyboard flow; the plan card is their home.
- Bad: an answer can start a paid chat turn or agent task, within the existing caps.
