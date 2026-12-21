# Board → Ideas: work through every idea

One dense list of every idea in the project (Backlog, not in Up next), to go through them quickly and choose what goes next (AI-1081). It replaces the **Can pick** chip.

**How it works:** the view reads the board's tickets (`GET …/board`) and lists the ideas, newest first, each with its key and title, the first line of its description, its epic, size, age and a **Refined** badge when its Ready checklist is met. Up next uses `POST …/up-next` (as [Move several Ideas to Up next](move-ideas-to-up-next.md)); Drop cancels the ticket with the reason "Dropped in ideas review" (`POST …/cancel`); Undo moves it back with `POST …/stage` to Backlog, where it lands in Ideas. Keep writes nothing to the server: it remembers the idea as reviewed in this browser, so the header can say "12 to review · 30 kept".

**How to use:** open **Board → Ideas** (`/p/<project>/board/ideas`, or `/ideas` for the last project). For each row press **Up next** (refine starts when the project's auto-refine is on), **Keep** (stays in Ideas, leaves the to-review list) or **Drop** (cancels it). Keys on the focused row: `j` / `k` move, `u` Up next, `s` keep, `d` drop, `x` select, `Enter` open. After a decision, focus moves to the next row. Every decision shows a message with **Undo**. Tick rows (or press `x`) to act on several at once from the bar at the foot. **Sort**: Newest, Oldest, By milestone and epic (`?sort=`). By milestone and epic puts a header over each milestone (roadmap order) and each epic under it, and each header's tick picks every idea in it, so a whole epic or milestone moves to Up next (or is kept or dropped) in one action, beside picking single ideas. **Filter** matches key, title, description or epic title. **Show kept** brings kept ideas back, each with **Review again**; when everything is reviewed, **Review kept ideas again** starts a fresh pass.

**MCP:** `list_work` with `view: "can-pick"` lists ideas Andy can move now, `set_up_next` with `tickets` moves several, `cancel_ticket` drops one ([Board over MCP](board-over-mcp.md)). Keep has no MCP form: it is this browser's reading progress, not ticket state.

**Limits:** kept marks live in this browser only (cleared when the idea leaves Ideas). A pick of more than 50 ideas goes to Up next in parts of 50 (the batch route's cap), in order. Epics are not listed (they get no card).

**Where it lives:** `apps/web/src/pages/IdeasPage.tsx`, list rules in `apps/web/src/lib/ideas-review.ts`, writes in `useIdeaStageWrites` (`apps/web/src/lib/queries.ts`).
