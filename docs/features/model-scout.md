# Model check (model scout)

Shown in the web app as **Model check** (AI-692); the step id stays `scout`.

Once a week (Mondays 06:00 UTC) the control plane reads OpenRouter's public models list and recent agent-task outcomes, and proposes at most one tier change: a cheaper model with as good a success rate (5+ tasks on both), or a flag when a tier's model is gone. The proposal is a pending config change in the Needs-you inbox; nothing changes until Andy accepts it and edits the tier (AI-268: M10.17; logic AI-237: M10.5). Only tiers whose first route is on OpenRouter are checked, so with today's Claude-only tiers it proposes nothing. Off until its Terraform is applied (runbook `model-scout.md`).

**Model refresh** (AI-477, ADR-0190): the same weekly call reads Anthropic's model list (`GET /v1/models`, the Claude API key) and moves each alias (opus, sonnet, haiku, fable) to its family's newest version on its own, e.g. Fable 5.2 → 5.3. The list has no prices, so the new model keeps the old one's price, marked "price to confirm", until Andy confirms or corrects it in the Inbox or on Settings → Models. Routes naming a full model id stay pinned. Chat, the chat spend gate and run costs read the catalog. No key: the refresh is skipped and says so; nothing changes.

**How to use:** Inbox (pending change, entity `tiers`; model prices to confirm); Settings → Models → Model versions; MCP `list_config_changes`, `get_model_catalog`, `confirm_model_price`; REST `GET /api/models/catalog`, `PUT /api/models/catalog/<model>/price`, `GET /api/models/catalog/changes`; run it now: `gcloud scheduler jobs run model-scout-weekly --location <region>`
