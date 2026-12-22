---
title: Refine scores product and architecture impact; one Attention level replaces risk and confidence in the board label
status: proposed (accepted when merged)
date: 2026-12-22
---

# 0454 — Refine scores impacts and an Attention level

AI-1047: refine scored size, risk and confidence (AI-37). Risk says what a bad change could break, not whether a user notices the change or whether it reshapes the system, so the board label didn't tell Andy which Ready tickets need his eyes.

## Considered Options

1. **Two more refine scores and a fixed rule rolling them up.** Additive ticket fields; the rule lives in `packages/domain`, with no model call.
2. **One model-chosen attention level.** One field, but no per-part reason and no fixed rule to check.
3. **No change.** The label keeps missing user-facing and structural changes.

## Decision Outcome

Option 1.

- The ticket gains four nullable fields: `productImpact` and `architectureImpact` (low, medium or high), each with a reason of at most `SCORE_REASON_MAX` characters. A stored ticket without them reads them as null; no migration and no new store.
- The refine output schema requires both impacts and their reasons. Refine writes them only where the ticket's value is null, like risk. The web PATCH route and MCP `edit_ticket` edit them; `list_ready` returns them.
- `attention(ticket)` is the highest of risk and the two impacts, one level higher when confidence is low (High is the ceiling), null when none is set.
- `startScore`, the label the board and MCP share, becomes size and Attention ("S · low attention"). The per-part values and reasons stay on the ticket panel and in `list_ready`. Ready filters and `?sort=score` are unchanged.

## Consequences

- Refine output from an older procedure copy fails validation and writes nothing until it returns both impacts.
- Refine's text is untrusted agent output: the reasons are capped and shown as data, as risk's are.
- The label no longer names risk or confidence; Andy reads them on the ticket.
