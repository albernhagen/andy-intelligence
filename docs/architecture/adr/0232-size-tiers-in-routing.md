---
title: Which tier each ticket size runs on is part of a project's routing (global holds the defaults), S fast, M and L strong by default
status: proposed (accepted when merged)
date: 2026-12-08
amends: ADR-0062
---

# 0232 — Size tiers in routing

AI-634. Andy, 2026-12-08: "'by size' is cool but should allow me to pick tier by size options". Until now a step set to `by_size` took the ticket's tier from a fixed code map (`TIER_FOR_SIZE`: S → fast, M and L → strong; ADR-0050, ADR-0062).

## Decision Outcome

| Topic    | Decision                                                                                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stored   | `RoutingConfig.sizeTiers`: S, M, L → tier. Additive: a config stored without it, or missing a size, reads as `DEFAULT_SIZE_TIERS` (S fast, M strong, L strong), so nothing moves until Andy changes it.                                           |
| Scope    | Per project, like the rest of routing (ADR-0175): a project's own config holds its map; global's is the default for projects without one.                                                                                                         |
| Resolved | `tierFor(ticket, epic, sizeTiers)`: a ticket's or epic's `overrides.tier` still wins, else its size's tier in the project's `sizeTiers`; fast without a size. `buildRoute` and `routeLayers` pass the project's map.                              |
| Edited   | Project settings → Models → By size (web first); Settings → Models for the defaults; MCP `set_size_tier`, `get_routing` returns `sizeTiers`. Saved, logged and revertible like every routing change. A REST save without it keeps the stored map. |
| Cost     | A size on Frontier, with a background step on By size, shows a note on the page: every automatic run of that size uses Frontier (Fable by default). Per-task spend caps still hold (ADR-0028); no new cap is needed.                              |

### Consequences

- Good: Andy picks the model per ticket size without pinning each ticket.
- Bad: the tier a ticket shows "from size" now depends on its project's routing, so the ticket panel reads routing to label it.
