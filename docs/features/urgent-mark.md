# Urgent mark

Mark a ticket urgent so it stands out and sorts first on the board (AI-1150, ADR-0519). The mark is a flag on the ticket: it does not change the ticket's place in its column or which Ready ticket an agent builds next.

**How it works:** the ticket stores one flag, `urgent`, off by default; a ticket stored before it existed reads as not urgent. Creating a ticket (`POST …/tickets`) and editing one (`PATCH …/tickets/{id}`, MCP `edit_ticket`) set it through `TicketService`, after the usual check of the caller's access to the project, and each change is a `fields_changed` event naming who made it. The board reads it from `GET …/board` and lists urgent cards first in Up next and among Ready cards in Working (`urgentFirst` in `packages/domain/src/urgent.ts`); within the urgent and the other cards the stored order stays. Nothing writes a rank, and dispatch, the Needs-you inbox order and status counts ignore the flag.

**How to use:**

- **Board card:** the flag button at the card's lower right sets or clears the mark. Off a phone it shows on hover or focus, and always while the ticket is urgent; on a phone it always shows. An urgent card shows an "Urgent" marker.
- **Ticket page:** the **Urgent** switch in Details (not on epics, which have no card).
- **New ticket dialog:** the **Urgent** switch before you save.
- **MCP:** `edit_ticket` with `urgent: true` or `false`; `status` and `board` return it on each ticket.

Ready cards keep their queue number, which is the build order, so an urgent card can show a higher number than the card below it. A drag across the line between urgent and other cards is refused: set or clear the mark instead. The ticket's history says "marked the ticket urgent" or "cleared the urgent mark", with who did it.

**Where it lives:** the field on `Ticket` (`packages/contracts/src/entities/index.ts`), the board (`apps/web/src/pages/BoardPage.tsx`, `apps/web/src/components/board/BoardCard.tsx`, `board-drag.ts`), the ticket page (`apps/web/src/pages/TicketPage.tsx`), the New ticket dialog (`apps/web/src/components/NewDialog.tsx`) and `edit_ticket` (`apps/api/src/mcp/tools-tickets.ts`).
