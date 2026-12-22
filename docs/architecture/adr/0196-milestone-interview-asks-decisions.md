---
title: A milestone interview asks its open decisions as required or optional questions; the last required answer redrafts
status: superseded by 0338 (milestone interview removed, AI-959); was accepted
date: 2026-12-03
amends: 0181 (the interview's questions and where they show)
---

# 0196 — Milestone interview asks decisions

AI-485: Milestone drafting asks required/optional questions and redrafts N epics with M stories. Andy, 2026-12-03: the milestone should get the epic breakdown's question model (AI-481, ADR-0191). Before, the interview's questions were plain lines answered in a live chat, never required, and invisible outside the milestone page.

## Considered

| Option                                                 | Why not / why                                                                                                                                              |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An async agent task per milestone, like plan-epic      | Andy drives this step from the web, so it goes direct to Claude (chat gateway, ADR-0171); the interview already drafts N epics × M stories and has accept. |
| Ask them as `Question`s on a ticket                    | A milestone is not a ticket; questions need one. A placeholder epic would be noise.                                                                        |
| **Chosen:** extend the interview, answers on its draft | Reuses the interview's caps, accept and storage; the redraft is one more turn.                                                                             |

## Decision Outcome

| Topic      | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Questions  | `propose_breakdown` returns up to 10 questions in the breakdown's format (`BreakdownQuestion`: context, 2-5 options with consequences, a recommendation that is one option, `required`). The proposal uses every recommendation, so it can be accepted as is.                                                                                                                                                                                             |
| Old drafts | Stored question lines from before stay as they are (the stored schema takes both) and are read as optional questions with "Keep the default" or Andy's words.                                                                                                                                                                                                                                                                                             |
| Answers    | `MilestoneInterviewDraft.answers` (additive, default empty): one per question, matched by its line (a draft asks each line once). Stored by `POST …/interview/answers` or MCP `milestone_interview_answer`, against the draft's `runId` so an answer never lands on a newer draft, and against the answers read, so two can't overwrite each other.                                                                                                       |
| Redraft    | Answering the last open required question (or, with none required, the last open one) runs one interview turn now, as Andy (changing an answer runs none; a failed redraft is retried by sending), whose message lists every answer and the unanswered ones with the recommendation kept. Any message Andy sends carries the stored answers too. The new draft keeps only answers to questions it still asks word for word that its message didn't carry. |
| Needs-you  | A draft with an unanswered question is a Needs-you decision: `GET /api/milestone-interviews/waiting` (the owner's; empty for anyone else), the inbox's "Milestone questions", the header count, MCP `list_needs_me` `milestoneInterviews` and `status`. It leaves once answered, redrafted, accepted or started over.                                                                                                                                     |
| Caps       | None new (ADR-0191: each redraft is started by Andy's answer). The interview's 20 messages, 100,000 characters and $5, and the gateway's caps, bound it.                                                                                                                                                                                                                                                                                                  |

### Consequences

- Good: a milestone's open decisions reach Andy in the inbox with options and a pick, and the epics and stories follow his answers without another click.
- Bad: the answer that redrafts waits for the turn (10-90 seconds), and needs chat on; when chat is off the answer is kept and the panel says why.
