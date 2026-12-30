---
title: A new same-family model version takes the replaced model's price with nothing for Andy to confirm
status: proposed (AI-1330; accepted when its PR merges), amended by 0692 (only chat was on 5.6; agents now get the full id)
date: 2026-12-28
amends: 0190 (model catalog: provisional prices Andy confirms), 0284 (eval shown on the price-confirm item)
---

# 0642 — Same-family model versions are adopted without a price confirmation

AI-1330. Andy (2026-12-28): "we should automatically update models when they are version bumps in the same family for all projects", with no price to confirm. Under ADR-0190 the weekly refresh already moved each alias on its own, and every project's routes use aliases, so Opus 5.6 and Sonnet 5.6 were already running everywhere. What remained was a Needs-you item per new version asking Andy to confirm a price copied from the version it replaced, and a 2× spend reserve on that price until he did.

## Decision

- **Copied price is settled.** When the refresh moves an alias to a version the catalog can't price, the new model takes the replaced model's price and `priceFrom` names that model. The `provisional` flag is removed from `CatalogModel`; a stored one is dropped when the document is parsed, so prices waiting before this change stop waiting on the first read after deploy.
- **Code's list price wins over a copy.** `mergeCatalog` uses the code catalog's price for a model whose stored price was copied (`priceFrom` set). A release that adds a model's real list price to `DEFAULT_MODEL_CATALOG` corrects every copied price with no one acting. This PR adds Opus 5.6 and Sonnet 5.6 at their list prices, the same as 5.5 at release.
- **Spend gate reserve:** `PROVISIONAL_PRICE_RESERVE_FACTOR` (2×) is replaced by a ceiling with no confirm attached: the chat spend gate reserves a copied price at the highest known price of any model in the same family, field by field (`reservePrice`). Today a copied Fable price reserves at Fable 5.1's $10 / $50; Opus and Sonnet reserve at their list price. Cost figures use the copied price itself.
- **Removed:** the Inbox's "Model prices to confirm" group and MCP `get_model_catalog`'s `toConfirm`. One in, one out: this removes a Needs-you reason and adds nothing.
- **Kept:** Andy can still correct a price ("Correct price" on Settings → Default models, REST `PUT /api/models/catalog/<model>/price`, MCP `confirm_model_price`), owner only and logged. A move's task eval line (ADR-0284) now shows on the model's row on Settings → Default models and on each model in MCP `get_model_catalog`.
- **Unchanged:** aliases move only forward and only within a family; a route naming a full model id stays pinned.

## Consequences

- Good: a same-family release reaches every project within a week with nothing in Andy's inbox.
- Bad: if a new version costs more than the one it replaced, cost figures undercount by the difference until a release ships its list price or Andy corrects it; the spend gate's family ceiling holds it only up to the priciest known version. Successor versions have so far cost the same or less ([R-AI-268](../../security/risks/R-AI-268.md)).
