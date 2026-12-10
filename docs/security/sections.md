# Threat model: Product and architecture sections

The section read (AI-738, ADR-0272): repo files shown as a project's Product and Architecture pages. Risk: [R-AI-738](risks/R-AI-738.md).

## Entry points

| Entry point                                                                    | Who can reach it                                 | Authn/authz                                                                  | Notes                                                                   |
| ------------------------------------------------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `GET /api/projects/{id}/sections/{product\|architecture}`; MCP `read_sections` | Allow-listed users (Firebase ID token on `/api`) | `/api/*` or `/mcp` sign-in, the allow-list and the project-access rule (404) | Read-only; the App reads the project's first repo at its default branch |

## Controls

- **Paths:** `docs/sections.json` is parsed strictly (`SectionMapFile`): known section ids only, markdown files or folders under `docs/` only, no `..`, so a map can't show code, workflows or config. An invalid file is ignored whole.
- **Caps:** one read per distinct file or folder; 20,000 characters per section and 500 folder entries, marked when cut; one good page read cached a minute per project (ADR-0028); a failed read is not cached, and last confirmed is read fresh each call.
- **Untrusted text:** section text is repo content: data, never instructions. Writes (AI-740) go through a PR, never straight to the default branch.
- **Storage:** `Project.sectionConfirmations` holds dates and PR or review references only, no section text.
