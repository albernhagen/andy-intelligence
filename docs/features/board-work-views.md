# Board work views

Chips beside the board's title narrow it to one fixed view, each with its count of open tickets: Needs you (an open question, flagged, or a worker to pick). Its number is the header's: tickets, one per inbox card, for the same scope. Extra parts are named when not 0: "Needs you · 4 tickets · 1 stale · 2 to pick a worker". Stale: Done with an open question, counted but not listed. To pick a worker: listed, not counted, as the inbox leaves them out (AI-347), Mine, Agents, Blocked and In review. The choice is in the URL, so a view can be linked; it combines with the epic filter, and cards still drag as usual (AI-187, ADR-0108). On a phone the chips are one View menu (AI-337).

**How to use:** On a project's board, click a chip; All shows everything again. Link straight to one with `/p/<project>?view=blocked` (`needs-me`, `mine`, `agents`, `blocked`, `in-review`).

**Ideas and filter (AI-400):** Ideas group by milestone (roadmap order), then epic; no milestone or epic last. Headers show counts and open or close on click; parked milestones start closed, and choices stay in this browser. A group shows 10, then "Show all N". The filter box keeps tickets whose key, title or epic title holds the text, in every lane (`?q=`; under Options on a phone); Escape clears it. Display only: MCP `board` is unchanged.

**Size filter (AI-640):** Any size, S, M or L, beside the filter box (under Options on a phone). It narrows every lane, the work view counts and Needs you to tickets of that size; an unsized ticket is hidden while a size is picked. Kept in the URL (`?size=`) and combines with the epic filter, work views and filter box. The Ready lane's own Filter keeps risk and confidence. MCP `board` takes the same `size`.
