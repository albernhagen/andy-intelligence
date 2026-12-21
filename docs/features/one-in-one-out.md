# One in, one out

New product surface has to replace something (AI-771, epic AI-764: Simplify the product around steering). A ticket that adds a screen, a sidebar link, a setting, a store, a model step, an MCP tool or a Needs-you reason names in its body what it replaces, or says in one line why nothing can go.

**How it works:** the rule's wording lives once in `packages/domain/src/one-in-one-out.ts`. The refine chat, epic breakdown and plan change model turns put it in their prompts, so they ask or write the line; `AGENTS.md` and the procedures say the same, and the PR's adversarial review checks the diff for it.

**How to use:** nothing to turn on. When a ticket adds one of these without saying, refine asks what it replaces, as a normal refine question with a recommended pick: in the New ticket chat and on the ticket's refine. Epic breakdowns write it into each drafted ticket, or ask. A PR that adds one with no line on what it replaces or why nothing can go gets an adversarial review finding.

**Managed projects:** new projects' `AGENTS.md` carries the rule with a list that fits an app (screen, navigation link, setting, data store, API endpoint); existing ones get the manual update `agent-rules-one-in-one-out`. Refine and breakdowns apply it everywhere.
