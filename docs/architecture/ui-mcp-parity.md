# Web UI and MCP parity — inventory

Step 1 of AI-285: Web UI and MCP parity: every action in both, enforced by a test. Taken from `main` at `8a635f1` on 2026-11-21: the 79 signed-in `/api/*` routes and 62 MCP tools (`pnpm --filter @andy/api snapshot`), and every route the web calls (`apps/web/src`). **Parity** means Andy can do the same thing in the web UI and from Claude over MCP; since 2026-11-23 it is required only for actions Andy does from Claude (ADR-0148, rule under "One side on purpose"). Nothing here is built yet; Andy reviews the list first. Gaps in parked milestones (M6: Dev → prod releases, M7: Mobile, M8: Project members, M9: Add Jules + model routing) are listed apart and get no tickets.

## Matched: in both

| Action                                                   | Web route(s)                                                                    | MCP tool(s)                                                                                                                |
| -------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Needs-you inbox; answer a question                       | `GET /needs-you`, `POST /questions/:id/answer`                                  | `list_needs_me`, `answer_question`                                                                                         |
| Approve or reject an agent's plan                        | `POST …/runs/:id/plan-decision`                                                 | `approve_plan`, `reject_plan`                                                                                              |
| Project plan: read, decide                               | `GET …/plan`, `GET /project-plans/waiting`, `POST …/plan/decision`              | `list_needs_me`, `approve_project_plan`, `reject_project_plan`                                                             |
| Ticket: create, read, edit, parent, comment, ask         | `POST …/tickets`, `GET /tickets/:key`, `…/readiness`, `…/questions`, `PATCH …`  | `create_ticket`, `status`, `edit_ticket`, `set_ticket_parent`, `comment_ticket`, `ask_question`                            |
| Ticket: move, rank, Up next, cancel, archive             | `POST …/stage`, `…/up-next`, `…/cancel`, `…/archive`, `PATCH` rank              | `move_ticket`, `reorder_ticket`, `cancel_ticket`, `archive_ticket`                                                         |
| Assumptions                                              | `POST …/assumptions/:id/accept`, `…/promote`                                    | `accept_assumption`, `promote_assumption`                                                                                  |
| Epic tickets and progress                                 | `GET …/tickets/:id/epic`                                                        | `status` (epic key)                                                                                                        |
| Start refine or build                                    | `POST …/tickets/:id/runs`                                                       | `refine`, `build`                                                                                                          |
| Worker and executor                                      | `GET`/`PUT …/worker`, `…/executor`                                              | `status`, `set_worker`, `set_executor`                                                                                     |
| Ticket history and agent tasks (paged on MCP)            | `…/tickets/:id/events`, `…/tickets/:id/runs`, `…/runs/:runId`                   | `ticket_history`, `list_runs`, `get_run` (AI-293)                                                                          |
| Which layer set worker, tier, route                      | `GET …/tickets/:id/routing`                                                     | `status` (`routing`) (AI-282, PR #301)                                                                                     |
| Night launch, its status, stop; the morning report       | `GET`/`POST …/night`, `POST …/night/stop`; report arrives as an epic comment    | `night_status`, `launch_night`, `stop_night`; report in `status` and `list_needs_me`                                       |
| In flight; work across projects; Now strip (AI-545); digest | `GET …/in-flight`, `GET /work`, `GET /now`, `GET …/digest`                   | `list_in_flight`, `list_work`, `now`, `digest`                                                                             |
| Retry the digest summary (AI-323)                        | `POST …/digest/summary/retry`                                                   | `retry_digest_summary`                                                                                                     |
| Reviews page: each review type's latest run and 12-week trends (AI-592), the weekly summaries (AI-593), per project and across projects; decide a finding; Run now a weekly type | `GET /system-reviews`, `GET …/system-reviews`, `POST …/system-reviews/:runId/findings/:id/decision`, `POST …/system-reviews/:type/run` | `system_reviews`, `decide_system_review_finding` (AI-584), `run_system_review` (AI-591) |
| Dashboards; DORA metrics                                 | `GET /dashboard`, `…/dashboard`, `…/dora`                                       | `dashboard` (AI-295)                                                                                                       |
| Releases: deployments, tickets, release notes | `GET …/releases` (Releases page, AI-189: M6.10) | `list_releases` (AI-183: M6.9) |
| Promote and rollback, and their requests | `ReleaseActions` (promote) and each release's Roll back to this on the Releases page (AI-199: M6.12, AI-550) | `promote`, `rollback`, `list_release_requests` |
| Project list; settings (except below)                    | `GET /projects`, `GET`/`PATCH /projects/:id`                                    | `list_projects`, `get_project_settings`, `set_setting` (each `ProjectSettings` field but Builds, AI-780)                                               |
| Project setup checklist | `GET …/setup` | `project_setup` (AI-287) |
| Architecture foundation: read, open the PR | `GET`/`POST …/architecture` (Project settings → Setup) | `architecture_status`, `seed_architecture` (AI-494) |
| Brief chat: read, send a message, start over | `GET`/`POST`/`DELETE …/brief/chat` (the web streams the reply) | `brief_chat`, `brief_chat_reset` (AI-421) |
| Plan chat: read, send a message, start over | `GET`/`POST`/`DELETE …/plan/chat` (the web streams the reply) | `plan_chat`, `plan_chat_reset` (AI-432) |
| Brief questions: answer one, redraft with answers (AI-502) | `POST …/brief/draft/answers`, `POST …/brief/draft/redraft` | `answer_brief_question`, `redraft_brief` |
| Plan questions: answer one, redraft with answers (AI-486) | `POST …/plan/answers`, `POST …/plan/redraft` | `answer_plan_question`, `redraft_project_plan` |
| Ideate chat: read, send a message, start over, record the epic | `GET`/`POST`/`DELETE …/ideate/chat` (the web streams the reply), `POST …/ideate/chat/record` | `ideate_chat`, `ideate_chat_reset`, `ideate_chat_record` (AI-433) |
| Milestone interview: read, send a message, start over | `GET`/`POST`/`DELETE …/milestones/:milestoneId/interview` (the web streams the reply) | `milestone_interview`, `milestone_interview_reset` (AI-434) |
| Refine chat on a ticket: read, send a message, start over, apply the proposal | `GET`/`POST`/`DELETE …/tickets/:ticketId/refine-chat` (the web streams the reply), `POST …/refine-chat/apply` | `refine_chat`, `refine_chat_reset`, `refine_chat_apply` (AI-436) |
| Milestone interview: accept the proposal (creates its epics and stories) | `POST …/milestones/:milestoneId/interview/accept` | `milestone_interview_accept` (AI-452) |
| Milestone interview: answer a question (the last required one redrafts); list drafts with open questions | `POST …/milestones/:milestoneId/interview/answers`, `GET /api/milestone-interviews/waiting` | `milestone_interview_answer`, `list_needs_me` (AI-485) |
| Onboarding steps: read, mark a hand step done | `GET …/onboarding`, `POST …/onboarding/marks` | `project_setup` (`onboarding`, `mark`; AI-381) |
| Baseline version and drift; open the App's update PR; apply its settings | `GET …/baseline`, `POST …/baseline/update`, `POST …/baseline/settings` | `baseline_status`, `open_baseline_update` (AI-496), `apply_baseline_settings` (AI-694) |
| Baseline config: each item follow, off or keep local (reason); skip a catch-up | `GET …/baseline-config`, `PUT …/baseline-config/items`, `PUT …/baseline-config/catch-up-skips` | `get_baseline_config`, `set_setting` (`baselineItem`, `catchUpSkip`) (AI-586) |
| The board, every stage | `GET …/board` | `board` (AI-296) |
| Roadmap of milestones; milestone map | `GET /roadmap`, `…/roadmap` (AI-202 screen) | `roadmap`; `milestone_map` (MCP only) |
| What's next: a project's next actions | `GET …/next-actions` (the board's card) | `next_actions` (AI-445) |
| Create a project | `POST /projects` | `create_project` (AI-297) |
| Add project's repo picker | `GET /github/repos` | `list_installed_repos` (AI-562) |
| Milestones: list, create, edit, set status, attach an epic | `GET`/`POST …/milestones`, `PATCH …/milestones/:id`, `PUT …/tickets/:id/milestone` (AI-311: epic panel, roadmap, board) | `list_milestones`, `create_milestone`, `edit_milestone`, `set_milestone_status`, `set_epic_milestone` (AI-304) |
| List local runners | `GET /runners` | `list_runners` (AI-294) |
| Revoke a local runner | `POST /runners/:id/revoke` | `revoke_runner`, owner only (AI-351, ADR-0143) |
| Settings changes: list, revert                           | `GET …/config-changes`, `POST …/config-changes/:id/revert`                      | `list_settings_changes`, `revert_settings_change`                                                                          |
| Config proposals: list, accept, reject, sweep, scope     | `GET /config-changes`, `POST …/accept`, `…/reject`, `…/decide`, `…/scope`, `…/config-proposals/sweep` | `list_config_changes`, `accept_config_change`, `reject_config_change`, `set_config_change_scope`, `sweep_config_proposals` |
| Pause, runs at once                                      | `PATCH /projects/:id`                                                           | `set_setting` (`paused`, `runsAtOnce`)                                                                                           |
| Needs-you email: configured?, test send | `GET /notify/email`, `POST /notify/email/test` | `set_setting` `emailNotifications` and `test_email` (AI-289) report `emailConfigured`; today's count and cap are web-only |
| Daily digest email: on/off, hour, send now (AI-558) | `GET /notify/email` (`digest`), `PATCH /notify/email/digest`, `POST /notify/email/digest/send` | `set_setting` `dailyDigest` (no value: read), `send_digest_now` |
| Quota: read, clear idle | `GET /quota`, `POST /quota/clear` | `get_quota` (AI-286), `clear_quota_idle` |
| Model catalog: read, confirm a price (history web only) | `GET /models/catalog`, `PUT …/{modelId}/price`, `…/changes` | `get_model_catalog`, `confirm_model_price` |
| Spend caps: read, set, history, revert (project, global) | `GET …/spend`, `PUT …/spend-caps`, `GET`/`PUT /spend-caps`, `…/changes`, revert | `get_spend`, `set_setting` (`spendCaps`, `globalSpendCaps`), `list_spend_cap_changes`, `revert_spend_cap_change`                |
| Spend per provider | `GET …/spend/providers` | `get_spend` (`byProvider`, AI-288) |
| Routing: read, edit (global, project), confirm a project's, history, revert | `GET`/`PUT /routing`, `PUT …/routing`, `POST …/routing/confirm`, `GET /routing/changes`, revert | `get_routing`, `set_setting` (`tierRoutes`, `providerRouting`, `stepTier`, `sizeTier`, `stepMode`), `confirm_routing`, `list_routing_changes`, `revert_routing_change` |
| Who am I                                                 | `GET /me`                                                                       | `status` (`signedInAs`)                                                                                                    |
| Ranked Ready list with scores and filters | The board's Ready lane filters (AI-343); `GET …/ready` | `list_ready` |

## Gaps and their tickets (smallest first)

| Ticket                                                                 | Direction | Size | Missing side                                                 |
| ---------------------------------------------------------------------- | --------- | ---- | ------------------------------------------------------------ |
| AI-290: Parity: ask a question on a ticket over MCP                    | done      | S    | `POST …/tickets/:id/questions` → `ask_question`              |
| AI-291: Parity: edit_ticket sets needs-attention, risk and confidence  | done      | S    | `PATCH` fields → `edit_ticket`                               |
| AI-292: Parity: set the daily question cap over MCP                    | done      | S    | `PATCH dailyQuestionCap` → `set_setting` `dailyQuestionCap`          |
| AI-293: Parity: a ticket's full history and runs over MCP              | done      | S    | Built: `ticket_history`, `list_runs`, `get_run` (now matched) |
| AI-294: Parity: list runners over MCP | done | S | Built: `list_runners` (ADR-0135; now matched) |
| AI-351: Parity: revoke a runner over MCP | done | S | Built: `revoke_runner`, owner only (ADR-0143; now matched) |
| AI-295: Parity: dashboards and DORA metrics over MCP                   | UI-only   | S    | Built: `dashboard` (now matched)                             |
| AI-296: Parity: the board, every stage, over MCP | UI-only | S | Built: `board` (now matched) |
| AI-321: Milestone create and edit over MCP | done | S | Built: `create_milestone`, `edit_milestone` (ADR-0136; now matched) |
| AI-298: Parity: ranked Ready list in the web UI                        | MCP-only  | S    | Built: `GET …/ready` and the Ready view (now matched)        |
| AI-299: Parity: ideate from the web UI                                 | MCP-only  | M    | Built: the board's Ideate form starts an ideate agent task (now matched) |
| AI-300: Parity: registry test that every action has a route and a tool | done | M | Built: `apps/api/src/parity.ts` and `parity.test.ts` |

## Gaps owned elsewhere

| Action                      | Today                      | Where                                                                                             |
| --------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------- |
| What's new (release notes)  | Neither                    | AI-159: What's new (page and `whats_new` tool; PR #234 open)                                      |

## Parked (no tickets)

None. The one parked row, which layer set worker, tier and route, shipped in both with AI-282 (PR #301) and is listed as matched.

M6, M7 and M8 add no gap today: their settings that exist (environments) are already in both.

## One side on purpose (the parity test records the reason)

The registry `apps/api/src/parity.ts` (AI-300) holds every action with its routes and tools; `parity.test.ts` fails when a route or tool is in no action, names one that doesn't exist, or has one side without a reason. No open gaps today (AI-351 matched revoking a runner).

**Which actions need both sides (ADR-0148):** those Andy does from Claude: tickets, questions, plans, milestones and runs. A new settings action may be web only: add its name to `WEB_ONLY_ALLOWED` in `parity.ts` with a `oneSide` reason. The test fails for a web-only action off that list, and for any web-only action whose route is under tickets, epics, questions, the Needs-you inbox, plans, milestones, runs, agent tasks, ideate, the roadmap or the night launch, even if listed (a best-effort route match; the allow-list is the main control). Existing MCP tools stay. AI-320 matched starting the plan-project and ideate agent tasks: `start_plan_project` and `start_ideate` over MCP; in the web, the Project plan card's button and the board's Ideate form (AI-299).

| Action                                                | Side     | Reason                                                                                                   |
| ----------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| Turn Builds on or off                                 | Web only | ADR-0063: Builds is set only in the app                                                                  |
| Register a runner                                     | Web only | Returns the runner token once; a token should not land in a chat transcript                              |
| OAuth consent (`POST /oauth/approve`)                 | Web only | The browser half of MCP sign-in                                                                          |
| GitHub App setup (`/github`, `/manifest`, `/connect`) | Web only | GitHub's manifest flow needs a browser                                                                   |
| `submit_brief`, `submit_project_plan`                 | MCP only | Written by a Claude session following `onboard.md` and `plan-project.md`; the web shows and decides them; the setup path (AI-373) also submits the brief through `POST …/brief` |

Not covered here: step 4 of AI-285 (refreshing a long-lived Claude session's tool list) has no ticket yet.
