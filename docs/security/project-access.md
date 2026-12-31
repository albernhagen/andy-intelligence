# Threat model: Project access

One check decides whether a caller may read a project, for API routes and MCP tools alike (AI-252: M8.3: One project-access check for API routes and MCP tools). Risk: [R-AI-252](risks/R-AI-252.md). Code: `apps/api/src/project-access.ts`; a PR that widens access there waits for Andy (ADR-0748).

## Where the check runs

| Entry                                                                                                                                                                      | Project it reads              | Refusal                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `/api/projects/{projectId}[/…]` (every method)                                                                                                                             | `projectId`                   | `404 {"error":"project not found"}`, the same body as an unknown project                                             |
| `/api/tickets/{KEY}`                                                                                                                                                       | The key's prefix, lowercased  | `404 {"error":"ticket not found: KEY"}`, as an unknown ticket                                                        |
| `/api` query `project` or `projectId` (`/api/work`, `/api/now`, `/api/routing`)                                                                                            | the value                     | `404 {"error":"project not found"}`                                                                                  |
| JSON body of an `/api` write: `project`, and ticket keys in `ticket`, `tickets`, `parent`, `parentId`, `sourceTicketId` (AI-1198), `blockedBy`, `above`, `below` or `epic` | `project`; each key's prefix  | `404` with that one's unknown body (e.g. `ticket not found: OPS-9`, as an unknown blocker today); nothing is written |
| MCP tool with a `project` input (required or given)                                                                                                                        | `project`, lowercased         | Tool error `project KEY not found`; the handler doesn't run                                                          |
| MCP tool with a ticket key in `ticket`, `tickets`, `parent`, `parentId`, `sourceTicketId` (AI-1198), `blockedBy`, `above`, `below` or `epic`                               | Each key's prefix, lowercased | Tool error `ticket not found: KEY`; the handler doesn't run                                                          |

- Order on `/api/*`: sign-in and allow-list (401, 403), body cap, then this check. Strangers never reach it, so a refusal can't tell them a project exists.
- Each refusal logs a `WARNING` with the actor (`user:<uid>`) and project id; never the email (ADR-0015).
- Never 403: a project you can't read looks like one that doesn't exist.
- **Fail closed:** an `/api` route with no project in its path runs only if listed in `CROSS_PROJECT_ROUTES`, and an MCP call naming no project only for a tool in `CROSS_PROJECT_TOOLS` (both in `project-access.ts`). Anything else gets `404 not found` and an `ERROR` log; `registries.test.ts` fails on it first.
- HEAD matches as GET (Hono answers it with the GET handler). A write's body is parsed as JSON whatever its content type, so no header hides its keys.
- A ticket id (not a key) in a body only ever resolves in the path's own project, so it names nothing new.

## Today

`ownerOnlyAccess()`: every allow-listed caller is the owner and reads every project, so nothing changes. `projectAccess` is a required `createApp` argument with no default: `main.ts` and the tests pass the rule explicitly, and an app without one doesn't typecheck and throws at start-up. The app hands the same rule to the `/api` middleware and the MCP endpoint.

**Cost estimates (AI-457):** a project's roadmap and MCP `board` may use other projects' finished-ticket costs for a size range (two dollar figures and a count, no ticket data), only from projects `canRead` allows the caller, checked per project on both entry points.

## What it doesn't cover yet

- **Cross-project routes and tools** (lists, dashboard, inbox, question answers, config changes by id, owner settings): allowed by the lists above, each with what it reads. A note that says "not filtered yet" marks one that returns projects the caller can't read. Some filter only part of their answer: `GET /api/needs-you` and MCP `list_needs_me` check `canRead` for blockers and review alerts, but not for tickets, questions, waiting merges or dependency alerts; their notes list both parts. Before anyone but the owner can sign in, everything marked must filter (M8.7: Cross-project lists per member).
- **Writes:** roles decide them in the permission function (M8.4, M8.6), not here.

**Platform files rollouts (AI-1057):** `GET /api/baseline/rollouts` and MCP `baseline_status` without `project` list every managed project's state in each platform change. Both filter with `canRead` per project before any read, so a project the caller can't read is never read (no GitHub calls, no due manual update ticket opened), listed or counted. At most 10 projects are read per call (`ROLLOUT_PROJECTS_MAX`); the rest show as not checked. Each read goes through the same per-repo cache as the project's Platform files settings (5 minutes; refresh at most every 10 s per repo). Risk: [R-AI-1057](risks/R-AI-1057.md).

**Create a project (AI-297):** `POST /api/projects` and MCP `create_project` both call `ProjectService.register`, which requires the owner action `register_project`; it validates the key and repos and stores the project, starting nothing.

**Milestones (AI-304, ADR-0131):** `…/milestones` routes and MCP `list_milestones`, `create_milestone`, `edit_milestone`, `set_milestone_status`, `set_epic_milestone` name their project, so this check covers them. Reads are open to project readers; writes need the owner action `change_milestones`, and attaching refuses another project's milestone. Ticket edits (PATCH, `edit_ticket`) can't set a milestone. Agent tasks have no MCP tools.

**Cached all-projects views (AI-707, AI-708):** `GET /api/needs-you`, `GET /api/roadmap` and `GET /api/config-changes` each keep their answer per caller (the key holds the uid) for at most 60 s, so a caller never gets another's answer. When members exist (M8.5), a removed member can still see their last answer for up to 60 s unless the write that removes access moves the all-projects counter (`_all`); that write must.
