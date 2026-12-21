# Move several Ideas to Up next

Pick any number of Ideas on the board and send them to Up next in one action, so refine picks each one up (when the project's auto-refine is on) instead of dragging them one at a time (AI-999).

**How it works:** the board sends the picked keys to `POST /api/projects/{p}/up-next`, and `TicketService.setUpNextMany` moves each Idea to Up next in the order given. It answers with what moved and why any didn't.

**How to use:** on the board, hover an Ideas card and tick its checkbox, or focus it and press `x`; on a phone, tap **Select** beside the Ideas count, then tap cards. While anything is picked, a click on an Ideas card picks it instead of opening it, Shift-click picks every card between it and the last one picked, and ⌘/Ctrl-click still opens a new tab. **Select all** picks every Idea the filters show. The bar at the foot of the board shows how many are picked: **Move to Up next** moves them, in the order picked, after the tickets already in Up next, and a message says how many moved and why any didn't (already in Up next, no longer in Backlog, changed meanwhile). **Clear** or `Esc` drops the picks.

**MCP:** `set_up_next` with `tickets` (keys from one project) and `upNext: true` does the same ([Board over MCP](board-over-mcp.md)).

**Limits:** at most 50 tickets in one move. Only Ideas can be picked: Up next is reordered by dragging, and other stages move one ticket at a time.

**Where it lives:** `TicketService.setUpNextMany` (`packages/domain/src/tickets.ts`), `POST /api/projects/{p}/up-next` (`apps/api/src/tickets.ts`), the board's selection (`apps/web/src/components/board/use-idea-selection.tsx`, `SelectionBar.tsx`, `apps/web/src/lib/idea-selection.ts`).
