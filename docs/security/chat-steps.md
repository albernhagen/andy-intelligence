# Threat model: Claude chat steps (plan, ideate, milestone interview)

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

- **Entry points:** `GET`, `POST`, `DELETE /api/projects/:id/milestones/:milestoneId/interview`; MCP `milestone_interview`, `milestone_interview_reset`; accept below. Owner only (`start_run`); approved milestones only; one interview per project.
- **Sent:** the brief, the milestone and its case, other milestones' names and outcomes, this milestone's epic titles: escaped, untrusted.
- **Output tool:** `propose_breakdown` (spec, questions, epics with stories): checked and stored as a draft. A turn creates nothing.
- **Accept (AI-452, ADR-0182, R-AI-452):** `POST …/interview/accept`; MCP `milestone_interview_accept`. Owner only (`start_run`, `change_milestones`). Creates the draft's epics on the milestone and their stories in Ideas (at most 6 of 6), stores the spec on the milestone, deletes the interview. Claimed by an atomic checked write and a lease; resumable; never twice. No model call.
