# 2026-12-10: Product and architecture sections: model, files and read (AI-738)

**Cause:** Andy chose option C for a living Product and Architecture section (Dec 10, epic AI-737): repo files stay the source of truth. Pages (AI-739) and in-place edits (AI-740) wait on the UX design (AI-765); this slice is the model and the read they build on.

**Change (ADR-0272, `sections.ts`):** 13 fixed sections over two pages; a default layout outside owner-merge paths; `docs/sections.json` moves sections to a file, a heading or a folder (this repo maps its existing docs); `Project.sectionConfirmations` for last confirmed; `GET /api/projects/{p}/sections/{page}` and MCP `read_sections`, cached and capped.

**Open:** ADR status in the decisions list needs a read per ADR; left to AI-739's design.
