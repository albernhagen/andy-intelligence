---
title: A model alias move starts one task eval run, shown on the new version's price-confirm item
status: proposed, amended by 0642 (the eval shows on the model's row; no price-confirm item)
date: 2026-12-11
amends: 0245 (only the owner starts a task eval run)
---

# 0284 — Alias move starts a task eval run

AI-703 (epic AI-667, spike AI-672). The weekly model refresh (ADR-0190) moves an alias such as `sonnet` to its family's newest version on its own. Nothing showed whether agent work got better or worse on the new version until a run was started by hand.

## Decision Outcome

- When a refresh moves at least one alias, the refresh starts one task eval run of every case (up to 5), as the system. Its trigger names each alias and both versions. All the moves in one refresh share that run.
- The run keeps ADR-0245's limits: one run in flight, subscription routes only, stop at the 80% quota reserve. A refused start never fails the refresh; the reason is stored instead.
- Each moved-to model in the catalog stores `eval`: the run's id, or why none started (`CatalogModelEval`). The price-confirm item (Inbox, Settings → Models; MCP `get_model_catalog` `toConfirm[].eval`) shows the run's progress, then its pass rate and cost per passed case beside the last finished run on the same models from before the move (ADR-0282's comparison), or says there was none.
- Only the owner can still start a run by hand.

## Consequences

- At most one automatic run a week, and only in a week an alias moved; it spends subscription quota, never money.
- An alias that moves while a run is in flight gets no run; its item says so and Andy can start one by hand.
