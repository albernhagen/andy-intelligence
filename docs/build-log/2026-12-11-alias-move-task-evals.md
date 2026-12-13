# 2026-12-11: Model alias move starts a task eval run (AI-703)

**What:** when the weekly model refresh moves an alias, it starts one task eval run as the system (ADR-0284). The new version's price-confirm item shows the run's pass rate and cost per passed case beside the last run from before the move; MCP `get_model_catalog` returns the same in `toConfirm[].eval`.

**Done:** AI-700 to AI-703 (the task eval set). **Next:** pick effort levels per route (AI-675) from the eval results.
