# What's next

Each project's board opens with a **What's next** card (AI-445): what Andy does next to move the project on, in order, each with one button that opens where it is done. It leaves out what the inbox lists (AI-545: "Act on N items" and "Draft tickets for an epic", `outsideInbox`); MCP `next_actions` keeps the whole list. Nothing else to do: "What's next: nothing outside the inbox." On a phone the card sits below the stage and is one line (the first action, "+N" for the rest), so the first ticket stays near the top.

| Action                    | Shown when                                                                                                                 | Opens                          |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Act on N items            | The project's inbox has rows with an action: the same number as its inbox heading and side nav (AI-539); MCP only          | The inbox                      |
| Merges held: main is red  | A repo's merge queue has been held over 30 minutes because its default branch is red (AI-505, ADR-0199)                    | Its checks on GitHub (new tab) |
| Setup step N of 12        | The setup path ([setup-path.md](setup-path.md)) has a step left; not for a project with stories and no plan                | Setup                          |
| Approve a milestone       | The project has no stories yet, its roadmap has milestones and none is approved                                            | The roadmap                    |
| Draft tickets for an epic | The project has no stories yet and the first approved, unfinished milestone has an epic with no tickets (AI-430); MCP only | That epic                      |
| N tickets are blocked     | Open tickets wait on a ticket not Done: the board's Blocked chip, same number (AI-542)                                     | The board's Blocked view       |

One rule (`nextActions` in `packages/domain`) and one reader serve the card and MCP, so they can't differ. It replaces the board's setup bar and its "No stories yet" card. The reader uses cached reads only: the board's tickets (one document read while the project is unchanged), the roadmap built from them, the plan and, while setup is open, the onboarding steps and brief status (owner only: other readers get no setup action). The Needs-you number reads what the inbox reads (`readWaiting` in `apps/api`), with this project's roadmap. A failed roadmap or setup read drops only its own actions.

**How it works:** the API builds the list with the `nextActions` rule in `packages/domain` from cached reads of the board, roadmap, plan and setup steps. The board card, MCP `next_actions` and the REST route all read the same list.

**How to use:** open a project's board; MCP `next_actions` with `project`; `GET /api/projects/<id>/next-actions`.
