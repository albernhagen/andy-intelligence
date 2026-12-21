---
title: A split ticket closes as Cancelled instead of going back to Ideas
status: proposed
date: 2026-12-21
amends: 0392 (the Parent row)
---

# 0396 — A split ticket closes as Cancelled instead of going back to Ideas

AI-1085. ADR-0392 kept the parent of a split in Ideas with refine's reason as its `sentBackReason`, so it showed a "Sent back" badge though its work now lives in the new tickets. Andy found the badge on many ideas misleading (Dec 21). Worse, moving such a parent back to Up next starts refine, which splits it again into duplicates (AI-1014 nearly did).

## Decision Outcome

| What               | Decision                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Split non-epic     | Moves to Cancelled, stage reason `Split into <keys>: <reason>`. Its open questions are withdrawn; `sentBackReason` stays empty.                       |
| Tickets it blocked | Their `blockedBy` swaps the parent's key for every new ticket's key: a Cancelled blocker never counts as finished, so leaving it would block forever. |
| Split epic         | Unchanged: back to Ideas with the links and no reason. Its stories hang under it.                                                                     |
| "Sent back" badge  | Left only for refine's `send_back` outcome, which asks Andy to make the ticket clearer.                                                               |

## Consequences

- The parent's text and history stay readable on its page; Andy can reopen it by moving it to Backlog.
- A criterion the split dropped is not checked for; refine's split already carries the parent's criteria into the pieces.
- Existing split parents were closed by hand once (only AI-1014 in project AI).
