# Settings changes and revert

Every project-settings write is logged, and Andy can revert one. Project routing saves are listed and revert here too (AI-275); global routing changes are on Settings → Default models.

**How it works:** the API stores each write with who, when, before and after, and reason. A revert sends the old values back through the normal write (logged too) and marks the original reverted. It is refused when a field changed since, naming the newer change; over MCP, never for a Builds switch (ADR-0063).

**How to use:** Project settings (`/p/<project>/settings`) → Changes → Revert; MCP `list_settings_changes`, `revert_settings_change`
