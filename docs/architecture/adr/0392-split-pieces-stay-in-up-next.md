---
title: A split of an Up next ticket puts its pieces in Up next
status: proposed
date: 2026-12-21
amends: 0075 (Ideas and Up next: the split outcome)
---

# 0392 — A split of an Up next ticket puts its pieces in Up next

AI-1080. ADR-0075 put a split's children in Ideas. Refine only runs on Up next tickets, so every split dropped work Andy had already pulled forward back into a lane where nothing runs (AI-1014's four pieces sat in Ideas until moved by hand, Dec 21).

## Decision Outcome

| What          | Decision                                                                                                                                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New children  | Go to Up next in the parent's place: ranked after the parent and before the next Up next ticket, in the split's order. Refine picks them up as runs end, under the usual caps.                                 |
| Parent        | Unchanged: back to Ideas with the links (a feature also with the reason).                                                                                                                                      |
| Kept children | A story an epic re-split keeps (same title) stays where it is.                                                                                                                                                 |
| Fan-out cap   | A parent an agent created (its `created` event's actor is `agent:…`, e.g. an earlier split's piece) splits into Ideas. Splitting never chains past one level: one Up next ticket starts at most 1 + 5 refines. |
| Replays       | A child already in Up next, or moved out of Ideas since it was created, is left where it is.                                                                                                                   |

## Consequences

- Automatic refine spend grows by at most 5 runs per split, bounded by the cap above and the existing per-project run and question caps.
- A split of an agent-made ticket still needs Andy (or a plan) to move its pieces on.
