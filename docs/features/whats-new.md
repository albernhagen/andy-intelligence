# What's new

**Removed from the web app (AI-775).** `/p/<project>/whats-new` and `/digest` open Insights' State view; What changed now opens that view ([what-changed.md](what-changed.md), AI-784). MCP `whats_new` returns the same What changed groups; the stored release notes below are unchanged. What the page showed:

Release notes and project status on one page: per top-level epic, tickets done, in review, in progress and not started, and what needs Andy; then every PR merged into the default branch, newest first, by day, one line each ("What changed", ticket, PR), opening to "How it works", "Needs you" and the feature file, ADR and runbook it touched. A PR without a note shows its title, marked "No note" (ADR-0121). Status names the project's merge mode, and each change says who merged it: "merged by the mode (all-clean)" when the gate did, else the person (AI-218)

**How it works:** the web page is gone. The API still stores each merged PR's release note, and MCP `whats_new` returns the same What changed groups.

**How to use:** Header → What's new in a project (`/p/ai/whats-new`); filter by epic; the [Releases page](releases-page.md) is its own sidebar entry (AI-550); waiting items and status sit beside the changes (first on a phone), with Open inbox (`G I`); window 24 hours, 14, 30 or 90 days (`?days=`). MCP `whats_new` with `project`, optional `since`, `until`, `epic`. Every PR description carries the block (`release-note` check): `What changed:` (≤ 25 words), `How it works:` (≤ 45), optional `Needs you:` (≤ 25). Build PRs write it from the agent's `releaseNote` (else from the ticket title), so they pass the check untouched (AI-663).
