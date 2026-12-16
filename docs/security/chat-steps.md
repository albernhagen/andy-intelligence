# Threat model: Claude chat steps (plan, ideate, milestone interview, refine, epic draft)

The chat steps after the brief chat. The gateway, the key, outbound requests, spend, request time and late writes (`rev`): [`chat.md`](chat.md). PRs that change one of these steps update this file.

## Plan chat (AI-432)

- **Entry points:** `GET`, `POST` (server-sent events) and `DELETE /api/projects/:id/plan/chat`; MCP `plan_chat`, `plan_chat_reset`. Owner only (`decide_plan`), behind the allow-list. Message ≤ 8,000 characters.
- **Brief:** read by the control plane from the default branch each turn and sent as escaped, untrusted data, cut at 60,000 characters. The brief's text leaves for the Claude API; nothing else from the repo does.
- **No fetch:** the turn passes no hosts, so the web fetch tool isn't offered.
- **Output tool:** `propose_plan` is never run; its input is untrusted, checked with the plan schema (every milestone with its case), and stored as the project's proposal. A failing input keeps the old plan. Nothing is created until Andy approves.
- **Stored:** the conversation on the project, capped (20 messages from Andy, 100,000 characters, $5), removed when the plan is approved or rejected. Replies and plan text are shown as plain text.
- **Late writes:** as the brief chat's `rev`; also nothing is written once the plan is being approved or approved.

## Ideate chat (AI-433)

As the plan chat, except:

- **Entry points:** `GET`, `POST`, `DELETE /api/projects/:id/ideate/chat`, `POST …/ideate/chat/record`; MCP `ideate_chat`, `ideate_chat_reset`, `ideate_chat_record`. Owner only (`start_run`).
- **Output tool:** `propose_epic`: its input is checked (ideate schema) and stored as a draft that creates nothing.
- **Record:** the draft is recorded as a submitted ideate result is (ADR-0050), one at a time; then conversation and draft are deleted.

## Milestone interview (AI-434)

As the plan chat, except:

- **Entry points:** `GET`, `POST`, `DELETE /api/projects/:id/milestones/:milestoneId/interview`; MCP `milestone_interview`, `milestone_interview_reset`; accept and answers below. Owner only (`start_run`); approved milestones only; one interview per project.
- **Sent:** the brief, the milestone and its case, other milestones' names and outcomes, this milestone's epic titles: escaped, untrusted.
- **Output tool:** `propose_breakdown` (overview: what, why, how (AI-637); summary, spec, questions, epics with their tickets; all rendered as safe markdown): checked and stored as a draft. A turn creates nothing.
- **Answers (AI-485, ADR-0196):** `POST …/interview/answers`; MCP `milestone_interview_answer`; `GET /api/milestone-interviews/waiting` (empty for anyone but the owner). Owner only (`start_run`). An answer (at most 1,000 characters) is stored on the draft by a checked write against its `runId`; the last required one runs one interview turn as Andy, within the interview's caps. Answers go to Claude as Andy's words in his message, never in the system prompt.
- **Accept (AI-452, ADR-0182, R-AI-452):** `POST …/interview/accept`; MCP `milestone_interview_accept`. Owner only (`start_run`, `change_milestones`). Creates the draft's epics on the milestone and their stories (at most 6 of 6), then sends each story on: Ready when it meets the Definition of Ready, else Up next, where auto-build and auto-refine take them (AI-639, R-AI-639); stores the spec on the milestone, deletes the interview. Claimed by an atomic checked write and a lease; resumable; never twice. No model call.

## Refine chat (AI-436, ADR-0187, R-AI-436)

As the plan chat, except:

- **Entry points:** `GET`, `POST`, `DELETE /api/projects/:id/tickets/:ticketId/refine-chat`; MCP `refine_chat`, `refine_chat_reset`; apply below. Owner only (`start_run`); backlog tickets (Ideas or Up next, ADR-0233) with no open question, never an epic; one refine chat per project. Message ≤ 4,000 characters.
- **Sent:** the ticket (fields, its epic, answered questions, assumptions), the brief and the architecture overview (each cut at 30,000 characters) and the repo's file paths (≤ 1,500), read with the App's installation token: escaped, untrusted. No file contents beyond those two.
- **Output tool:** `propose_refinement` (fields and gaps in a refine result's shape): checked and stored as a draft. A turn changes nothing on the ticket.
- **Apply:** `POST …/refine-chat/apply`; MCP `refine_chat_apply`. Owner only. Through the refine gate (`RefineGate.applyChat`): the proposed fields over the ticket's own, open gaps asked or assumed under ADR-0075's caps, Ready when nothing is open; then the chat is deleted. Ids derive from the chat run, so a repeat writes nothing new. No model call.

## Epic draft (AI-527, ADR-0205, R-AI-527)

As the plan chat, except:

- **Entry points:** `POST /api/projects/:id/tickets/:ticketId/breakdown/draft` (server-sent events); MCP `start_epic_breakdown`, `reject_epic_breakdown`; the redraft after an epic's last required answer (`POST /api/questions/:id/answer`, MCP `answer_question`). Owner only (`start_run`); top-level epics in approved milestones, under ADR-0155's checks. Chat off: the plan-epic agent task instead.
- **Sent:** the epic data a plan-epic task gets (epic, milestone and case, children's titles, send-back note, answers), the draft under review and the brief (cut at 40,000 characters): escaped, untrusted. No repo access, no fetch.
- **Output tool:** `propose_tickets`: checked with `EpicBreakdownProposal` and stored as the waiting draft as Andy; question ids from the chat run. A failing or cut-off draft stores nothing.
- **Not a conversation:** nothing is stored but the draft. The run carries the epic; one draft per epic in flight.

## Weekly summary (AI-593, ADR-0230, R-AI-593)

As the plan chat, except:

- **Entry points:** none of its own: the weekly review pass (`POST /system-reviews/weekly-pass`, the watchdog queue's OIDC token) runs it. Read through `GET /api/projects/:id/system-reviews`, `GET /api/system-reviews` and MCP `system_reviews`.
- **Sent:** the project's stored review runs (verdicts, summaries cut at 1,200 characters, open findings ≤ 30 with evidence cut at 300), trends and last week's summary: escaped, untrusted. No repo access, no fetch.
- **Output tool:** `write_summary`: checked with `SystemReviewSummaryOutput`; risks are refs resolved to stored findings and linked by the system. A failing or cut-off answer stores `failed` with why.
- **Automatic spend:** one per project a week, 2 tries, 1 per pass, $0.50 and 2,000 output tokens per turn, under the spend caps.

## New work sort (AI-916, R-AI-916)

As the plan chat, except:

- **Entry points:** `POST /api/projects/:id/new/sort`; MCP `sort_new_work`. Owner only (`start_run`). Description ≤ 8,000 characters.
- **Sent:** Andy's description only, escaped as untrusted data. No brief, no repo access, no fetch. Runs on the project's `chat` route.
- **Output tool:** `sort_new_work`: checked with `NewWorkDraft` (kind, title, body, outcome, reason, each capped) and returned, never stored. It creates nothing: Andy confirms or switches the kind and submits the kind's own form, which makes the same create calls as before.
- **Caps:** one turn, 1,024 output tokens, $0.10, under the spend caps. Chat off, failed or an answer that doesn't fit: a fallback ticket from Andy's own text, with why.
