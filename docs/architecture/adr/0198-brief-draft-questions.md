---
title: "A brief draft asks its open decisions as questions stored on the draft; the last required answer redrafts it"
status: "superseded by 0343 (brief draft questions removed, AI-960); was proposed"
date: 2026-12-03
amends: 0191 (its question model, extended to the brief draft), 0167 (draft-brief questions change shape), 0174 (a brief chat turn may run on an answer)
---

# 0198 — Brief draft questions

AI-502: Brief drafting asks required/optional questions and redrafts with answers. Split from AI-486 (ADR-0195: the project plan's questions), which this follows.

## Context

A brief draft (`Project.briefDraft`, from a draft-brief task or the brief chat) asked one-line string questions, answered as `Q:` / `A:` lines in free-text feedback. Andy could miss that the draft had filled gaps with defaults. Like a plan, a draft has no ticket to ask on.

## Decision Outcome

| Topic           | Decision                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Questions       | `BriefDraftOutput.questions` becomes up to 10 `DraftQuestion`s (ADR-0191's format: required or optional, context, 2-5 options with consequences, a recommendation that is one option), from draft-brief (`draft-brief.schema.json`) and the chat's `propose_draft`. The draft uses every recommendation.                                                                                   |
| Older drafts    | A stored draft's string questions read back as none (dropped on read; its answers and research stand); a redraft asks again in the new format. Drafts are short-lived (cleared when the brief PR opens), so no upgrader.                                                                                                                                                                   |
| Where they live | Answers on the draft (`BriefDraft.answers`: question index, answer, who, when; additive, default empty), stamped by `draftedAt`.                                                                                                                                                                                                                                                           |
| Where Andy sees | The brief step, beside the draft (chat and agent pages), with the shared `DraftQuestions` component. Not in Needs-you: Andy is on the brief step when a draft lands; a draft-brief task's end already toasts there.                                                                                                                                                                        |
| Answer          | `POST …/brief/draft/answers` and MCP `answer_brief_question`, owner only (`submit_brief`), naming the draft's `draftedAt` as read: after a redraft a stale click is refused. Answering again replaces the answer.                                                                                                                                                                          |
| Redraft         | ADR-0191's rule: the last required answer (or, with none required, the last one) redrafts at once as the one who answered: a brief chat turn when chat is on, else a draft-brief task. The task has no notes (they live in Andy's browser), so it works from the previous draft, whose research keeps them. Both prompts carry `<answers>` (settled and unanswered with the default used). |
| By hand         | With an answer and no required question open: "Redraft with answers" (`POST …/brief/draft/redraft`, MCP `redraft_brief`). The page's own Redraft (notes and feedback) also carries the answers.                                                                                                                                                                                            |
| Late answers    | An answer given after the redraft started moves into the new draft with its question, answered (as ADR-0195).                                                                                                                                                                                                                                                                              |
| Fetchable hosts | Only answers Andy typed add hosts a draft-brief task may fetch (ADR-0170); an answer equal to an option's label is agent text and adds none.                                                                                                                                                                                                                                               |
| Caps            | ADR-0191: no cap of its own. The chat's per-conversation caps (20 messages, $5) and the task's one-in-flight rule, dial, global cap and spend caps bound it; a chat at its cap falls back to the task.                                                                                                                                                                                     |

### Consequences

- Good: the brief's open decisions reach Andy as answerable questions with a recommendation, not one-liners in feedback.
- Good: brief and plan share `DraftQuestion`, `DraftAnswer`, the redraft rules (`draft-questions.ts`) and the web component.
- Bad: a draft-brief redraft from answers can't re-read pages linked only in the original notes.
- Bad: brief questions don't count in Needs-you; the brief step is their home.
