---
title: Product and architecture sections live in the project's repo, mapped by docs/sections.json
status: proposed
date: 2026-12-10
---

# 0272 — Product and architecture sections live in the repo

AI-738, epic AI-737. Andy chose option C of the living-section design (Dec 10): each project gets a Product and an Architecture page made of fixed sections, the repo's files stay the source of truth, and the control plane holds only pending changes (AI-740) and when each section was last confirmed.

## Decision Outcome

| What             | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sections         | Product: overview and vision, users, goals and non-goals, features, glossary, open questions. Architecture: overview, components, data, outside services, decisions, constraints and quality bar, open questions. A fixed enum (`SectionId`); a new section is an additive change.                                                                                                                                                            |
| Where each lives | One path per section: a file, one heading in a file (`file.md#slug`, GitHub's anchor) or a folder (`dir/`, listed). Default layout: one file per section under `docs/product/` and `docs/architecture/`, decisions in `docs/architecture/adr/`. None of these is an owner-merge path (ADR-0224), so a docs PR can merge on green checks; a test holds that.                                                                                   |
| Section map      | The repo's own `docs/sections.json` (`{ "sections": { "<id>": "<path>" } }`) moves any section; the rest keep the default. Repo-is-truth covers the map too: no control-plane setting, and a map change is a reviewed PR. An invalid file is ignored whole and its problem shown. This repo maps its existing brief, `ARCHITECTURE.md` headings, features folder, glossary and ADRs instead of duplicating them.                              |
| Last confirmed   | `Project.sectionConfirmations` (additive, `{}` by default): per section, when and by whom (a merged PR, a review, or Andy). Written by the follow-ups (AI-740 docs PRs, AI-741 first fill, weekly reviews); null until then.                                                                                                                                                                                                                  |
| Read             | `GET /api/projects/{p}/sections/{product\|architecture}` and MCP `read_sections`, one service. Who may read is the project-access rule (AI-252). One code-host read per distinct file or folder plus the map, a good read cached a minute per project and page (failures are not cached; last confirmed is read fresh); text capped at 20,000 characters and folders at 500 entries, marked when cut. Section text is untrusted repo content. |

### Consequences

- Good: agents, Andy and the pages read the same files; no copy drifts. Managed projects need no step: no map, default layout, sections show missing with where they would be written.
- Bad: the decisions folder lists file names only; ADR status needs a read per ADR, left to the page's design (AI-739). A section mapped to a heading moves if the heading is renamed (shown missing; this repo's map is checked by a test).
- Risk: [R-AI-738](../../security/risks/R-AI-738.md).
