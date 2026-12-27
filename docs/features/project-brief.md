# Project brief

Each project's product context in `docs/product/brief.md` (ADR-0053): written on the Product page and sent as a PR Andy merges (AI-960, ADR-0343). Agent tasks read it: at dispatch the control plane puts it in the prompt as untrusted, escaped, capped data; refine gets all of it, plan and build the Architectural expectations (ADR-0117), which include the design direction and where the design file lives (ADR-0132). No brief: the task starts without one.

**Write it on the Product page (AI-960, ADR-0343):** the brief form, the notes draft (`draft-brief`), the brief chat and their questions are gone. On a new project the setup path's brief step links to the Product page: edit its sections (Idea, Users and business, Vision, Goals and non-goals, Architectural expectations, Open questions, Future ideas), then send the changes. A repo with no brief gets one from those sections in the same PR. MCP: `edit_section`, `send_section_changes`.

**View and edit it after onboarding (AI-744):** the brief is the top of the Product page and follows it: a docs PR that changes a section the brief draws on rewrites the brief in the same PR, trimmed to the word caps at a sentence or list-item end; an answer the brief already has is kept when the section is over its cap or is a first-fill draft (AI-1304) (see [`product-architecture-pages.md`](product-architecture-pages.md)). The Edit the brief form is gone; its old links (`/p/<project>/brief`, `/p/<project>/product/brief`) open Product. MCP `read_brief` stays; `edit_brief` was removed (AI-960).

**Future ideas (AI-937):** things Andy wants after version one, written down but not planned. On the Product page, the **Future ideas** section (`docs/product/future-ideas.md`) holds the full list; the brief keeps its first 60 words as its last section, under the fixed note "Not in scope until moved into Goals or a ticket.", so refine reads them as later, never as scope. The section appears in the brief only when it has items, so older briefs are unchanged. MCP: `futureIdeas` on `read_brief`; `edit_section` with `product.future`.

**How it works:** the brief is a file in the project's repo, written by a PR from the Product page's sections. At dispatch the control plane puts it in the task's prompt as untrusted, escaped, capped data.

**How to use:** write the sections on the Product page and send the changes, then merge the PR. MCP `brief_status` says whether the brief is on the default branch yet, as the setup path (AI-373) shows it; `read_brief` reads it.
