# What changed

Since Andy last looked, what was built, in two groups: **Product** (features and other Product sections) and **Tech** (Architecture sections, decision records and infra). It opens Insights' State view and replaces the What's new page (AI-784; design: `docs/spikes/AI-765.md`, "Understanding what was built").

**How it works:** each PR merged into the default branch already stores a release note (ADR-0121). The note now also records which Product and Architecture section files the PR changed (`docs/features/`, `docs/product/`, `docs/architecture/`, decision records) and which infra files (`infra/**/*.tf`), and whether it is drift: a feature ticket's PR that changed code but no section file. What changed is computed on read from those notes, with no model call: a PR that changed a Product file is a product entry; one that changed an Architecture file, a decision or infra is a tech entry (a PR can be both). Each entry is the note's "What changed", its "How it works" under it (without any `Catch-up:` tail that older notes stored, AI-1006), and a link to the section. "Last looked" and each section's "last opened" are kept in the browser's storage, so no store is added; a first visit counts the last 7 days.

| Where                                  | What                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Insights → State, first card           | What changed since your last visit; switch to 7 or 30 days. Opening it sets "last looked" to now           |
| Product and Architecture, top of page  | One line: "Since you last looked: 4 product changes, 3 tech changes", and See what changed                 |
| Product and Architecture, each section | "Changed Dec 9" while a merge changed its file after you last opened it; press it to mark the section read |
| Daily digest, weekly summary item      | The week's product and tech changes, three of each and a count of the rest, then drift                     |
| Daily digest, What changed item        | Per project, the last 24 hours' product and tech changes, three of each and a count of the rest (AI-794)   |
| MCP `whats_new`                        | The same groups and drift, in `changes` and in the text                                                    |
| Old `/p/<project>/whats-new` URL       | Opens Insights' State view                                                                                 |

**How to use:** pick a project, open **Insights** in the sidebar; What changed is the first card. Each entry links to its section on Product or Architecture. Over MCP: `whats_new` with `project` and optional `since`.

**Keeping it current:** a PR that changes a feature updates its Product section (how it works, how to use it), and one that changes a component updates its Architecture section (tech, infra, decisions). That is the existing docs-ship-with-the-change rule (ADR-0022, the table in `AGENTS.md`). A feature's merge that changed code but no section is stored as drift and listed in the weekly summary. The build and ship-pr procedures (step 3 of each) say so too (AI-929). Managed projects get this with no step: it reads the same release notes and the default section layout. Data model: ADR-0287.

**Not yet:** drift is not yet a finding of the weekly review agent itself, only of the weekly summary, What changed and Insights (AI-928).

**Limits:** section files are matched by path (`docs/product/`, `docs/features/`, `docs/architecture/`); a project whose `docs/sections.json` points a section elsewhere still gets its page marks (they use the page's own layout), but Insights' link may land on the page's overview. Notes recorded before AI-784 carry only feature and decision links and are never drift. Last looked is per browser: a phone and a laptop each keep their own. "Last looked" moves only after the card's read succeeds. One read holds at most 200 notes; past that, the oldest merges in the range are left out. The Insights card says so; the page marks and unread strip don't, so on a busy project a section changed near the start of the 30 days may show no mark.
