---
title: A stored model catalog keeps the model aliases on each family's newest version, refreshed weekly from the providers' model lists
status: accepted, amended by 0642 (copied prices need no confirmation) and 0692 (agents get the full model id)
date: 2026-12-02
---

# 0190 — Model catalog

AI-477: Weekly model refresh. Andy (2026-12-02): a job that runs about weekly, reads each configured AI provider's models, and moves the model aliases (fable, opus, sonnet, haiku) to the newest version, e.g. Fable 5.2 to 5.3 when it ships.

## Context and Problem Statement

Which Claude API id an alias names (`fable` → `claude-fable-5-2`) and each model's price were code constants in two places (`chat-route.ts`, `cost.ts`). A new release needed a PR. Anthropic's Models API (`GET /v1/models`) lists ids, names and limits, but no prices.

## Considered Options

| Option                                                                       | Consequences                                                                       |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A. Keep code constants, update by PR                                         | No new data. Every release waits for a PR.                                         |
| B. Weekly refresh proposes a change; Andy accepts it and prices it           | Nothing moves without Andy. A new model sits unused until he answers.              |
| **C. Weekly refresh moves the alias; price provisional until Andy confirms** | Aliases follow releases on their own. Costs use the old price until Andy confirms. |

## Decision Outcome

C (Andy chose it, 2026-12-02).

- **Data:** one document, `settings/modelCatalog` (port `ModelCatalogStore`): alias → model id, model id → price (`provisional`, `priceFrom`), `checkedAt`, `updatedAt` (optimistic concurrency). Read over the code's default catalog (`mergeCatalog`): code-known models are added, and an alias takes the newer of the stored and code versions.
- **Refresh:** the weekly model scout call (Mondays 06:00 UTC) also runs each provider's adapter. Anthropic's lists `GET /v1/models` with the existing Claude API key. An alias moves only forward and only within its family (`claude-<family>-<major>[-<minor>]`; dated snapshots and other ids are ignored). A newly seen model copies the replaced model's price, marked provisional.
- **Prices:** never guessed silently. A provisional price shows in the Inbox and on Settings → Models with a form; MCP `get_model_catalog` / `confirm_model_price` match. The chat spend gate reserves and counts a provisional price at 2× (`PROVISIONAL_PRICE_RESERVE_FACTOR`), so a pricier successor can't slip past the spend caps; cost figures show the copied price.
- **Pins:** only aliases move. A route naming a full id stays on it.
- **Readers:** chat model choice, the chat spend gate and run costs read the catalog (cached one minute). An unreadable store gives the last good read, else the code's catalog; the refresh and price confirms never write from a fallback read.
- **Log:** each alias move (actor `scout`) and each price confirm is a global ConfigChange, entity `model-catalog`.

### Consequences

- Good: a release reaches chat and cost figures within a week, with no PR.
- Bad: until Andy confirms, a new model's cost figures may be off by the price difference.
- Agent runs on Claude Code pass the alias to the CLI, which resolves it itself. The catalog keeps cost figures and chat in step; it doesn't control which version the CLI runs.
