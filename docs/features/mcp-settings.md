# Change settings from Claude

One MCP tool, `set_setting`, changes any setting the web settings pages change, except Builds, with the same checks as the web: only Andy, and over MCP `mergeMode` and `autonomy` never loosen merge mode (reading it also gives `mergeModeText` and `mergeModeRisk`, the settings page's words) (AI-780, ADR-0278). It replaced 31 per-setting `set_*` tools. The catalog is `apps/api/src/mcp/settings-catalog.ts`; the parity test fails when a web setting has no entry there.

**How it works:** the API's MCP server looks up the setting in its catalog, checks the caller and value, then writes it through the same path the web settings pages use. Each change is logged in Settings → Changes.

**How to use:** `set_setting` with `setting` (a name from the tool's list), `value`, `project` for a project setting (left out for a global one; routing settings are global without it) and an optional `reason`, kept in Settings → Changes. A project setting's name is its `get_project_settings` field, e.g. `{"project": "AI", "setting": "autoBuild", "value": true}` or `{"project": "AI", "setting": "systemReviews", "value": {"design": false}}`. A wrong name or value is refused with the valid ones. Read back with `get_project_settings`, `get_routing`, `get_spend` or `get_baseline_config`; revert with `revert_settings_change`.
