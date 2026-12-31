# andy-intelligence — Components: context sources

Overview and reading map: [ARCHITECTURE.md](ARCHITECTURE.md). Section numbers match the overview's headings (ADR-0061).

## 7. Components

### 7.6 Context sources (ADR-0033, ADR-0053)
Product and domain knowledge for agents, pluggable per project, behind a `ContextSource` port. Kinds: **markdown docs** in the repo (first), MCP servers such as Notion (later), custom skills such as a design skill reading `design.md` (ADR-0045, M4).

**Project brief** (ADR-0053, M5): `docs/product/brief.md` (idea, users, vision, goals, architectural expectations, open questions), written from the Product page's sections: the docs PR that changes a section the brief draws on rebuilds it (AI-744, AI-960, ADR-0343); the onboarding interview fills those sections. The questions are `platform/procedures/onboard.md`; a template (`buildBrief`, no model call) writes the sections and cuts each to the brief's word cap. Refine and plan raise a question when a ticket contradicts it; the build updates it in the same PR when Andy picks the brief. Ideate and refine read all of it, plan and build the expectations, reviews the goals. Built for agent tasks (AI-112, ADR-0117): dispatch reads it from the default branch and appends it to the prompt as an escaped, capped, untrusted `<brief>` block; refine gets all of it, plan and build the expectations; no brief, no block.

**Product and architecture sections** (ADR-0272): fixed sections read from repo files, mapped by `docs/sections.json`; edits are held as pending changes on the project and sent as one docs PR (ADR-0286, AI-740), the weekly review's Architecture fixes by Autopilot (ADR-0709, AI-1415); a plan change (ADR-0311, AI-774) reads them with the plan and open tickets in one model turn; a first-fill agent task drafts empty ones (ADR-0297); see [`features/product-and-architecture-sections.md`](../features/product-and-architecture-sections.md).

Scopes: global (Andy's standards) → project → pipeline step. Same sources for the devkit and the control plane (ADR-0032). Context is untrusted data; a project's agents see only its own sources plus global ones; credentials per project, read-only; external calls and sizes capped.
