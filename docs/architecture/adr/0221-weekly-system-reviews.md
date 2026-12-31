---
title: "Weekly system reviews: one read-only agent task per project, type and week, started by the control plane"
status: proposed, amended by 0384, 0448, 0754
date: 2026-12-06
---

# 0221 — Weekly system reviews

AI-588 (epic AI-580, Andy's option C, Dec 6): architecture, design and product reviews recur weekly on every project, by default, and land in the system review record (ADR-0218). Only the security review recurred before (a scheduled workflow that opens a PR per repo, ADR-0197).

## Decision Outcome

| Topic      | Decision                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mechanism  | A control-plane agent task, as the milestone review (ADR-0200), not a workflow + PR like the security review: managed repos need no new file (their `agent-run.yml` calls the platform executor at `main`), and Andy gets no weekly PR per type per repo to merge. The result lands straight in the record.                                                      |
| Steps      | One read-only run step per type: `architecture-review`, `design-review`, `product-review`. Each loads its own procedure and schema (`platform/procedures/<step>.md`, `.schema.json`) and has its own tier (strong by default). No ticket; the run carries no extra field.                                                                                        |
| Live types | `LIVE_WEEKLY_REVIEW_TYPES` (contracts): architecture only. Design (AI-589) and product (AI-590) join by adding their procedure and schema, their `prepare` (type-specific prompt data, or "not applicable" with a step) and their name to that list.                                                                                                             |
| When       | A pass every 6 hours, a named task on the watchdog queue (`QueuedCheck` kind `weekly_reviews`, the invoker's OIDC token) to `POST /system-reviews/weekly-pass`; each pass and each boot queues the next. A type is due when the project has no run of it this week (Monday 00:00 UTC), none in flight, and starts left. No new infra.                            |
| Record     | Source kind `weekly_review` (the week's Monday, the run id): run id `weekly-<type>-<week>`, so a week has one run per type. Findings get ids `<type>-<n>`, worst first; ADR-0218's verdict rule. New verdict `not_applicable`: the type doesn't apply yet (no architecture docs, no web UI); its summary says what would make it apply. Never counted as a pass. |
| Switch     | `Project.systemReviews` `{architecture, design, product}`, every type on by default (projects stored before read as on). Web: Settings → Automation, one switch per live type. MCP `set_system_review`; `get_project_settings` reads it. Logged like every setting.                                                                                              |
| Caps       | 80 turns and a 30-minute deadline per task; 2 starts per project and type per week (a first try and one retry), counted from the run store, failing closed when it can't count; 5 starts per pass across all projects; the dial, the global cap and the spend caps; paused, disabled or repo-less projects start none (ADR-0191).                                |
| Managed    | Applies to every registered project with no step: the pass lists all projects. No catch-up ticket.                                                                                                                                                                                                                                                               |

### Consequences

- Good: one mechanism for three review types; each type adds files, not plumbing.
- Good: no PR churn, no new credential, no new infra; spend is bounded per week and per pass.
- Bad: unlike the security review there is no CI-proven coverage (no Read-call counting): the agent states in its summary what it read and skipped. A coverage proof would need the executor to report reads per run; left for later if reviews prove shallow.
- Bad: the review reads the repo as it is (read-only, no git history), so "since last week" comes from last week's findings in the prompt, not a diff.
- Not done here: reading and deciding runs (AI-584), stale or failed reviews in Needs-you (AI-591).
