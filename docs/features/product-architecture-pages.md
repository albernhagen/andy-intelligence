# Product and Architecture pages

Two pages per project, where Andy reads what the product is and how it is built (AI-739, epic AI-737; design AI-765). Each shows the project's sections, read from its repo on the default branch (AI-738, ADR-0272: the repo is the truth), on the reading layout.

| Where                          | What                                                                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Sidebar → **Product**          | `/p/<project>/product`: the brief agents read first (overview, users, goals), then features, glossary, open questions, future ideas          |
| Sidebar → **Architecture**     | `/p/<project>/architecture`: what agents read before every build first (overview, constraints), then components, data, services, decisions   |
| Each section                   | Its file on GitHub and branch, when it was last confirmed and by what (a PR, the weekly review or Andy) or "not confirmed yet", its markdown |
| An empty section               | What will fill it, and the path it will be written to                                                                                        |
| A folder (features, decisions) | One row per file, linked; decisions newest first (oldest first, said so, when a folder passes the 500-file read cap)                         |
| Long content                   | Text taller than about 12 lines or lists past 8 rows fold behind "Show all"; the choice is remembered in this browser                        |
| Outline                        | Every section, empty ones marked; the one on screen highlighted; each section has its own URL (`#users`). On a phone: the Sections button    |

Both need one project: under All projects their links ask Andy to pick one (AI-775). Names live in `apps/web/src/lib/product-pages.ts`, so a rename is one file. Each file or heading section has **Edit**: the saved text shows marked Pending until its docs PR merges, and the page bar sends pending changes as one PR (AI-740; see [`product-and-architecture-sections.md`](product-and-architecture-sections.md)). The bar at the bottom is **Ask for changes**, the one chat box ([`ask-for-changes.md`](ask-for-changes.md)). This replaces the **Edit brief** link; the old Brief URL opens Product (AI-775).

**How it works:** the web app reads each section's file from the project's repo on the default branch and renders it on the reading layout. An edit is saved as Pending, and the page bar sends the pending changes as one docs PR.

**How to use:** pick a project, then **Product** or **Architecture** in the sidebar (on a phone, both are in the bottom bar). MCP `read_sections` (`project`, `page`) returns the same sections.

**The brief follows the page (AI-744):** the brief (`docs/product/brief.md`, 1,600 words) is rebuilt from the sections it draws on, with no model call. When a docs PR changes Overview (Idea), Users (Users and business), Goals (Goals and non-goals), Constraints and quality bar (Architectural expectations) Product open questions (Open questions) or Future ideas (Future ideas, AI-937), the same PR rewrites those brief sections in the brief template; Vision and the rest stay. Each rebuilt section is cut to its template cap (Idea 200, Users 200, Goals 300, Architectural expectations 400, Open questions 150, Future ideas 70 with its note); the bar over the page says which sections will be cut, and the section keeps its full text. A section mapped into the brief file itself is not rebuilt. What each task type gets is unchanged (ADR-0053, ADR-0117). The old **Edit the brief** form is gone; `/p/<project>/product/brief` opens Product.
