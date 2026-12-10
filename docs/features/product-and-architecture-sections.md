# Product and architecture sections

Each project's Product and Architecture pages are made of fixed sections read from its repo's default branch (AI-738, ADR-0272). The pages themselves come with AI-739; this is the read they use.

| Page         | Sections                                                                                             |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| Product      | Overview and vision, Users, Goals and non-goals, Features, Glossary, Open questions                  |
| Architecture | Overview, Components, Data, Outside services, Decisions, Constraints and quality bar, Open questions |

**Where each lives:** by default one file per section in `docs/product/` and `docs/architecture/` (decisions: the `docs/architecture/adr/` folder, listed). A repo can move any section with `docs/sections.json`: `{ "sections": { "product.users": "docs/product/brief.md#users-and-business" } }`. A path is a markdown file under `docs/`, one heading in one (`#` and the heading's GitHub anchor, ASCII; a repeated heading takes `-1`, `-2`) or a folder under `docs/` (trailing `/`). Nothing outside `docs/` can be mapped. An invalid map is ignored and its problem shown. This repo's map points at the brief, `ARCHITECTURE.md` headings, `docs/features/`, the glossary and the ADRs.

**What a read returns:** per section its path, `present` or `missing` (missing: empty, with the path it would be written to), its markdown or a folder's file names, whether it was cut (20,000 characters, 500 entries), and when it was last confirmed (by a merged PR, a review or Andy; null until the edit and fill tickets write it).

**How to use:** `GET /api/projects/<project>/sections/product` or `/architecture`; MCP `read_sections` (`project`, `page`). Anyone with access to the project; cached a minute. Section text is untrusted repo content.
