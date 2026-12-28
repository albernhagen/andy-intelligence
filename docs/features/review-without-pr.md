# Tickets with no PR never wait silently in Ready for review

Ready for review waits on a PR: its merge moves the ticket to Done. A ticket finished without one (a spike, a review, a hand step) has nothing to merge, so before AI-1012 it could sit there for good with no Needs-you row (AI-781 did, Dec 20). ADR-0351.

- **Sessions (MCP `move_ticket`):** a move into Ready for review needs an open PR; without one it is refused, naming the fix. A ticket with no open PR and no agent task moves from In progress straight to Done (through Ready for review, unforced). Agent rules say to comment the findings and follow-up tickets first (`AGENTS.md`, the managed template's Ticket flow, catch-up `agent-rules-no-pr-to-done`).
- **Hand moves (web, forced):** a move into Ready for review queues a check an hour later on the watchdog queue (the Verifying check's kind and route). Still there with no open PR and no other flag: flagged Needs-you, cause `review_no_pr`, with a comment and a Move to Done button; the ticket strip says "In review with no PR" with the same button instead of promising a merge.
- **Autopilot:** settles the flag by moving the ticket to Done (`move_to_done`, logged with Undo back to Ready for review), right after the flag or on the next pass; Do all on "tickets to move to Done" does the same. Before moving, it re-reads the PR the ticket links: when that PR is open (a session PR opened after the flag), it clears the flag and leaves the ticket for the merge (AI-1327, why `has_open_pr`).

**How it works:** ticket rules in the domain package run on every move and on the watchdog queue's check: `packages/domain/src/verifying.ts` (`checkReview`), `ticket-moves.ts` (`finishWithoutPr`), `autopilot-moves.ts`, `workflow-ticket.ts`.

**How to use:** nothing to set: every project gets it, managed ones included. Finish a no-PR ticket with MCP `move_ticket` to `done`; press Move to Done on a flagged one.
