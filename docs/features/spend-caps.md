# Spend caps

Each project's own caps on paid-model spend (daily, monthly, per task), shown beside the global caps (the ceiling; set by Andy on Settings → Default models, the code defaults until then, AI-276) with what the project and all projects spent today and this month. A project cap can only be lower than the global one.

**How it works:** the API stores the caps in settings and logs each change, project or global, so it can be reverted. The [spend gate](spend-gate.md) (AI-248) reads them before a paid agent task starts; nothing spends yet, since paid models haven't landed (AI-249).

**How to use:** project settings → Spend caps; Settings → Default models → Spend caps (global); MCP `get_spend`, `set_setting` (`spendCaps`, `globalSpendCaps`), `list_spend_cap_changes`, `revert_spend_cap_change`; `GET /api/projects/{id}/spend`, `PUT /api/projects/{id}/spend-caps`
