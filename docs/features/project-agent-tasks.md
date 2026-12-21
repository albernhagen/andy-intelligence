# Project agent tasks

A project agent task runs read-only on the project's repo with no ticket, one per project at a time. The one left is `first-fill` (AI-741): it drafts the Product and Architecture pages' empty sections (see [first fill](product-architecture-pages.md)). Shape an idea (`ideate`) was removed by AI-779 (ADR-0336), the brief draft (`draft-brief`) by AI-960 (ADR-0343), and the project plan (`plan-project`) by AI-961 (ADR-0344): new milestones come from Plan this change.

**How it works:** the API starts the task when Andy asks for it. It runs read-only on the project's repo, with no ticket and one per project at a time; `first-fill` drafts the empty Product and Architecture sections.

**How to use:** Product page → **Draft empty sections**.
