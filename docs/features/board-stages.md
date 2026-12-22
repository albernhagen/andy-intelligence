# Board stages: Ideas, Up next, Working, Done

The board shows four columns, the stages you see (AI-910, ADR-0361): **Ideas** (not chosen yet), **Up next** (chosen, waiting to start), **Working** (the platform has it) and **Done**. Cancelled shows only with archived tickets. Your one move is Ideas to Up next, and back; everything after that is the pipeline's.

**How it works:** nothing new is stored. `shownStage` (`packages/domain/src/shown-stage.ts`) works out each ticket's column from its stored stage: a Backlog ticket is in Ideas, or in Up next once it has an Up next place; while refine runs on it, it is in Working. Ready, In progress, Ready for review and Verifying tickets are all in Working, and `workingStep` names where each one is: Refining, Ready, Building, In review or Post-deploy check. Each Working card names its step; the column lists the furthest along first, and Ready cards keep their queue number and Next marker. The ticket page's workflow strip shows the same four stages, with the step under Working.

**How to use:** drag an Ideas card onto Up next to choose it (refine starts when the project's auto-refine is on), or pick several and use **Move to Up next** ([Move several Ideas to Up next](move-ideas-to-up-next.md)). Drag within a column to reorder it; in Working, only among cards at the same step. A drag never changes any other stage: a card dropped on Working or Done goes back to where it was. To move a ticket by hand anyway, use **Move… → Force move** on the ticket page. The Ready sort and filters sit at the top of Working.

**MCP:** `board` and `status` return `shownStage` and `workingStep` beside the stored `stage`; `board` lanes stay the stored stages ([Board over MCP](board-over-mcp.md)). `set_up_next` is the Ideas to Up next move.

**Limits:** stored stage names (Ready for review, Verifying) still show in a few places, such as dashboards, Needs-you advice and Force move; renaming those is a follow-up.

**Where it lives:** `packages/domain/src/shown-stage.ts`, the board (`apps/web/src/pages/BoardPage.tsx`, `apps/web/src/components/board/Lane.tsx`), the workflow strip (`packages/domain/src/workflow-ticket.ts`).
