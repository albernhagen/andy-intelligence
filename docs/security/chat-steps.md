# Threat model: Claude chat steps (refine, epic draft, weekly summary, new work sort, ideas review)

The chat steps (the brief chat was removed by AI-960, the plan chat by AI-961). The gateway, the key, outbound requests, spend, request time and late writes (`rev`): [`chat.md`](chat.md). PRs that change one of these steps update this file.

## Shared rules

Each step below follows these unless it says otherwise (they began as the plan chat's, AI-432):

- **Owner only**, behind the allow-list; message length capped per step.
- **Brief:** read by the control plane from the default branch each turn and sent as escaped, untrusted data. Nothing else from the repo leaves unless the step says so.
- **No fetch:** the turn passes no hosts, so the web fetch tool isn't offered.
- **Output tool:** never run; its input is untrusted, checked with the step's schema and stored as a proposal. A failing input keeps the old one. Nothing is created until Andy approves.
- **Shown** as plain text. **Late writes:** as every stored chat's `rev` ([`chat.md`](chat.md)).

## Plan chat (AI-432): removed

Removed by AI-961 (ADR-0344) with the project plan it drafted: no routes, MCP tools or stored conversations remain. Plan this change on the Product page plans milestones now.

## Ideate chat (AI-433): removed

Removed with Shape an idea (AI-779, ADR-0336): no routes, MCP tools or stored conversations remain.

## Milestone interview (AI-434): removed

Removed by AI-959 (ADR-0338): no routes, MCP tools, accept, answers or Autopilot rule remain. Stored interviews are dropped on read; a milestone's spec and settled answers stay (still untrusted model text, shown as plain text).

## Refine chat (AI-436, ADR-0187, R-AI-436)

As the shared rules, except:

- **Entry points:** `GET`, `POST`, `DELETE /api/projects/:id/tickets/:ticketId/refine-chat`; MCP `refine_chat`, `refine_chat_reset`; apply below. Owner only (`start_run`); backlog tickets (Ideas or Up next, ADR-0233) with no open question, never an epic; one refine chat per project. Message ≤ 4,000 characters.
- **Sent:** the ticket (fields, its epic, answered questions, assumptions), the brief and the architecture overview (each cut at 30,000 characters) and the repo's file paths (≤ 1,500), read with the App's installation token: escaped, untrusted. No file contents beyond those two.
- **Output tool:** `propose_refinement` (fields and gaps in a refine result's shape): checked and stored as a draft. A turn changes nothing on the ticket.
- **Apply:** `POST …/refine-chat/apply`; MCP `refine_chat_apply`. Owner only. Through the refine gate (`RefineGate.applyChat`): the proposed fields over the ticket's own, open gaps asked or assumed under ADR-0075's caps, Ready when nothing is open; then the chat is deleted. Ids derive from the chat run, so a repeat writes nothing new. No model call.

## Epic draft (AI-527, ADR-0205, R-AI-527)

As the shared rules, except:

- **Entry points:** `POST /api/projects/:id/tickets/:ticketId/breakdown/draft` (server-sent events); MCP `start_epic_breakdown`, `reject_epic_breakdown`; the redraft after an epic's last required answer (`POST /api/questions/:id/answer`, MCP `answer_question`). Owner only (`start_run`); top-level epics in approved milestones, under ADR-0155's checks. Chat off: the plan-epic agent task instead.
- **Sent:** the epic data a plan-epic task gets (epic, milestone and case, children's titles, send-back note, answers), the draft under review and the brief (cut at 40,000 characters): escaped, untrusted. No repo access, no fetch.
- **Output tool:** `propose_tickets`: checked with `EpicBreakdownProposal` and stored as the waiting draft as Andy; question ids from the chat run. A failing or cut-off draft stores nothing.
- **Not a conversation:** nothing is stored but the draft. The run carries the epic; one draft per epic in flight.

## Weekly summary (AI-593, ADR-0230, R-AI-593)

As the shared rules, except:

- **Entry points:** none of its own: the weekly review pass (`POST /system-reviews/weekly-pass`, the watchdog queue's OIDC token) runs it. Read through `GET /api/projects/:id/system-reviews`, `GET /api/system-reviews` and MCP `system_reviews`.
- **Sent:** the project's stored review runs (verdicts, summaries cut at 1,200 characters, open findings ≤ 30 with evidence cut at 300), trends, last week's summary and (AI-1361) the week's release notes, newest 60, each cut to 240 characters: escaped, untrusted. No repo access, no fetch.
- **Output tool:** `write_summary`: checked with `SystemReviewSummaryOutput`; risks are refs resolved to stored findings and linked by the system; product and architecture lines are `N…` refs resolved to the week's PRs (`https://` only), URLs in text removed. A failing or cut-off answer stores `failed` with why.
- **Automatic spend:** one per project a week, 2 tries, 1 per pass, $0.50 and 3,000 output tokens per turn, under the spend caps.

## New work draft (AI-916, R-AI-916)

As the shared rules, except:

- **Entry points:** `POST /api/projects/:id/new/sort`; MCP `sort_new_work`. Owner only (`start_run`). Description ≤ 8,000 characters.
- **Sent:** Andy's description only, escaped as untrusted data. No brief, no repo access, no fetch. Runs on the project's `chat` route.
- **Output tool:** `sort_new_work`: checked with `NewWorkDraft` (title and body, each capped) and returned, never stored. It creates nothing: Andy checks the drafted ticket and submits the ticket form, which makes the same create call as before. Tickets only since AI-1005.
- **Caps:** one turn, 1,024 output tokens, $0.10, under the spend caps. Chat off, failed or an answer that doesn't fit: a fallback ticket from Andy's own text, with why.

## Ideas review (AI-1292, R-AI-1292)

As the shared rules, except:

- **Entry points:** `POST /api/projects/:id/ideas/review`; MCP `review_ideas` with `refresh`. Owner only (`start_run`). Reading (`GET …/ideas/review`, `review_ideas` without `refresh`) needs project access only. Autopilot (`autopilot` actor, its `start_run`): the hourly repair pass queues one `idea_review` check per due project (`POST /projects/:id/idea-review`, invoker token), which re-checks Autopilot and the daily wait before its turn.
- **Sent:** the project's name, milestones (name, status, outcome), up to 40 Up next, 40 Working and 40 recently Done ticket titles, and up to 150 ideas (title, size, epic, date, first 300 characters of the description): escaped, untrusted. No repo access, no fetch. Runs on the project's `chat` route.
- **Output tool:** `recommend_ideas`: checked with `IdeaReviewOutput`; keys that aren't reviewed ideas and repeats are dropped. Stored as one record per project (`config/idea-review-{id}`), shown as plain text and markdown through the safe renderer. It moves nothing: Andy's own Up next, Keep and Drop act on it.
- **Automatic spend:** Autopilot projects only, at most once per 24 hours per project and only when the ideas changed, at most 2 projects per hourly pass; one turn, 16,000 output tokens, $1.50, under the spend caps. A failed turn never replaces a good stored review; it records `attemptedAt`, so Autopilot waits a day before trying again.
