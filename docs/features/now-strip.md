# Now strip

The inbox opens with a **Now** strip (AI-545): what the system is doing while you look at what waits on you. Three groups, each with its count; each entry is a link.

| Group         | Lists                                                                                                                                                                                        | Entry links to                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Running       | Tickets with an agent task queued or running: step and elapsed time ("Building · 12 min"), longest first                                                                                     | The ticket; the step opens the task |
| Stuck         | Agent tickets In progress with no task, or Ready for review with no open PR, with no Needs-you flag and no open question, unchanged for 30 minutes: nothing moves them and nothing tells you | The ticket                          |
| Shipped today | Tickets that reached Verifying ("merged") or Done since the start of your local day, newest first                                                                                            | The ticket                          |

Nothing in any group: one line, "Now: nothing running, nothing stuck, nothing shipped yet today." Five entries show per group, then "+N more"; the read returns at most 20 per group with full counts.

One rule (`nowStrip` in `packages/domain/src/now.ts`) serves the web and MCP. It reads the same cached boards as Work (first 50 projects by key), so it costs no extra reads. "Stuck" and "Shipped" use the ticket's last change (`updatedAt`), so an edit to a Done ticket today lists it as shipped.

The Running group links to Board → In flight ([in-flight-view.md](in-flight-view.md)), which lists every task, PR state and the Ready queue (AI-902).

Related (same ticket): Work has no Needs-you chip ([work-across-projects.md](work-across-projects.md)); the board's What's next leaves inbox items out ([whats-next.md](whats-next.md)).

**How it works:** the API runs the domain rule `nowStrip` (`packages/domain/src/now.ts`) over the cached boards on each read. The web inbox and MCP `now` both call it, so it costs no extra reads.

**How to use:** open the inbox (`/all/inbox` or `/p/<project>/inbox`). MCP `now` with an optional `project` and `since` (default 24 hours ago, at most a week); `GET /api/now?since=<ISO>&project=<id>`.
