---
title: A milestone's interview with Claude drafts its spec, epics and stories on the project; nothing is created from the draft
status: superseded by 0338 (milestone interview removed, AI-959); was accepted; questions amended by ADR-0196
date: 2026-12-01
amends: 0171 (a fourth chat step)
---

# 0181 — Milestone interview

AI-434: Interview with Claude on a milestone drafts its epics and stories (epic AI-420: Interactive Claude in the web app). Andy, 2026-12-01: turning an approved milestone into epics and stories should be a guided, manual step: Claude interviews him to settle the milestone's spec, then the epics and stories are created. This ADR covers the interview and its draft. Creating the tickets is AI-452: Accept a milestone interview to create its epics and stories; the entry from the roadmap is AI-453: Roadmap and milestone lead into the milestone interview.

## Context and Problem Statement

Today a milestone gets epics by hand or from ideate, and each epic gets tickets from a `plan-epic` agent task (ADR-0155): minutes per epic, one epic at a time, and nobody asks Andy what the milestone means first. ADR-0171 built the chat gateway; ADR-0174, ADR-0179 and ADR-0180 the stored-conversation pattern with an output tool.

## Decision Outcome

| Topic     | Decision                                                                                                                                                                                                                                                                                                       |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turn      | `POST /api/projects/:id/milestones/:milestoneId/interview` with Andy's message; the reply streams as server-sent events. One `milestone-chat` run through `ChatService`. Owner only (`start_run`). Only an approved milestone. MCP `milestone_interview` runs the same turn and returns it whole.              |
| Context   | Read by the control plane each turn and sent before Andy's newest message as untrusted data, escaped: the brief from the default branch (cut at 60,000 characters), the milestone with its case, the other milestones' names and outcomes, and the titles of this milestone's epics. No web fetch, no repo.    |
| Proposal  | Claude replies in a few lines, then calls the `propose_breakdown` tool with the whole proposal every round: a summary, the spec so far, the questions still open (at most 5) and the epics (at most 6), each with its stories (at most 6, the epic breakdown's ticket shape). Checked, then stored as a draft. |
| Questions | The open questions are a list in the proposal, so the web shows one answer box per question. Andy's answers go back as one message, each under its question.                                                                                                                                                   |
| Stored    | On the project (`milestoneInterview`: the milestone's id, the conversation, the draft). One interview per project at a time: another milestone's page says which one is under way. Start over (`DELETE`, MCP `milestone_interview_reset`) deletes it.                                                          |
| Creates   | Nothing. No ticket, milestone field or repo file changes from a turn or a draft.                                                                                                                                                                                                                               |
| Caps      | Per interview: 20 messages from Andy (4,000 characters each), 100,000 characters, $5; then start over. Per turn: 16,000 output tokens, no fetches, plus the gateway's caps. A failed turn stores nothing but its spend. A turn writes only while the stored interview is the one it started from.              |
| Web       | The milestone's page, while it is approved and not done: Interview with Claude. Start the interview, the streamed reply, the proposal so far (spec folded away, epics with their stories), Claude's questions with an answer box each, Start over.                                                             |
| Chat off  | The section says why and links to the project's model routing; epics are still added by hand and broken down per epic.                                                                                                                                                                                         |

### Consequences

- Good: Andy settles what a milestone means in minutes, and sees every epic and story before anything exists.
- Bad: the chat can't read the repo, so stories' `touches` and sizes are guesses; what only the code settles goes under the spec's Open questions.
- Bad: one interview per project at a time, to keep the project record small.
- Bad: until AI-452 the draft can only be read.
- Risk: R-AI-434.
