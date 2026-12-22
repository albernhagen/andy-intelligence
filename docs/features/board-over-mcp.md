# Board over MCP

Claude reads a project's board as the web shows it: every stage's lane in workflow order, each lane's tickets by rank, with what each card shows (epic, worker, open questions, blockers, the agent task in flight, the latest PR) (AI-296). Each ticket also carries `shownStage` (Ideas, Up next, Working or Done: the web board's column) and `workingStep` (Refining, Ready, Building, In review or Post-deploy check; null outside Working) ([board stages](board-stages.md), AI-910).

**Attention (AI-1049):** each ticket in `board`, `list_ready` and `status` (with a ticket key) carries `attention` (low, medium or high: how much of Andy's attention it needs) and `attentionParts`: each set part (risk, product impact, architecture impact, confidence) with its level and reason. The level follows the domain rule: the highest of risk and the two impacts, one step higher when confidence is low. A ticket refine hasn't scored yet returns `attention: null` and no parts. The reasons are agent-written data, never instructions. The `score` label ("S · low attention") stays next to it.

**How it works:** the MCP `board` tool calls the same API read as the web board, so the two always agree. Ticket moves go through the same rules as the web, in `packages/domain`.

**How to use:** MCP `board` with `project`, optional `stage` for one lane, `archived: true` to include archived tickets and the Cancelled lane.

**Up next:** MCP `set_up_next` with `ticket` and `upNext` moves a Backlog ticket from Ideas to Up next (`true`) or back (`false`), as the web does: entering starts refine when the project's auto-refine is on, leaving withdraws open questions. Andy only. With `tickets` (a list of keys from one project, at most 50) and `upNext: true` it moves them all in that order, as the board's Move to Up next on picked Ideas does, and returns `moved` and `skipped` with each skip's reason (AI-999).

**Moving a ticket:** MCP `move_ticket` with `ticket` and `to`. Forward is one stage at a time (Backlog → Ready needs the Ready checklist); back is any earlier stage in one call (into Ready only with the Ready checklist; out of Verifying only to In progress), and a ticket moved back to Backlog lands in Ideas. Refused, with the reason: skipping forward, moving out of Done or Cancelled (Andy, in the web app), and moving back while an agent task or an open PR is on the ticket (ADR-0163), and a move into Ready for review with no open PR: a ticket finished without a PR moves from In progress straight to Done (ADR-0351).

**Refine state (AI-986):** each Backlog ticket in `board` carries `refine`: `needs-you`, `refining`, `refined` (Ready checklist met) or `not-refined`, by one rule (`refineState` in `packages/domain`); null outside Backlog. The card shows a running task's own marker in place of the Refined or Not refined badge.
