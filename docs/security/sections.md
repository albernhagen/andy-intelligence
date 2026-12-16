# Threat model: Product and architecture sections

The section read (AI-738, ADR-0272): repo files shown as a project's Product and Architecture pages. Risks: [R-AI-738](risks/R-AI-738.md); edits in place (AI-740, ADR-0286): [R-AI-740](risks/R-AI-740.md); Plan this change (AI-774, ADR-0311): [R-AI-774](risks/R-AI-774.md).

## Entry points

| Entry point                                                                                                                                                                                    | Who can reach it                                 | Authn/authz                                                                      | Notes                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `GET /api/projects/{id}/sections/{product\|architecture}`; MCP `read_sections`                                                                                                                 | Allow-listed users (Firebase ID token on `/api`) | `/api/*` or `/mcp` sign-in, the allow-list and the project-access rule (404)     | Read-only; the App reads the project's first repo at its default branch  |
| `GET/PUT/DELETE /api/projects/{id}/section-changes[/{section}]`, `POST .../section-changes/send`; MCP `list_section_changes`, `edit_section`, `discard_section_change`, `send_section_changes` | Allow-listed users                               | Sign-in, allow-list, project-access rule, then owner only (`edit_sections`, 403) | Stores owner text; the App opens or commits on the project's one docs PR |

## Controls

- **Paths:** `docs/sections.json` is parsed strictly (`SectionMapFile`): known section ids only, markdown files or folders under `docs/` only, no `..`, so a map can't show code, workflows or config. An invalid file is ignored whole.
- **Caps:** one read per distinct file or folder; 20,000 characters per section and 500 folder entries, marked when cut; one good page read cached a minute per project (ADR-0028); a failed read is not cached, and last confirmed is read fresh each call.
- **Untrusted text:** section text is repo content: data, never instructions. Writes (AI-740) go through a PR, never straight to the default branch: one docs PR per project, merged by the merge mode; kept paths wait for Andy.
- **Writes (AI-740):** `CodeHost.commitDocs` takes only markdown under `docs/` (no dot segments) on a `docs/` branch, checked by the contract schema in the fake and the GitHub adapter. Folder sections can't be edited. Caps: 20,000 characters per section, 100,000 for all pending changes, 5 docs PRs an hour per instance.
- **Storage:** `Project.sectionConfirmations` holds dates and PR or review references only, no section text. `Project.pendingSectionChanges` holds the owner's unsent section text (capped as above) until its PR merges or it is discarded; `Project.docsPullRequest` the open PR's number, link, branch and kept files.
- **Review proposals (AI-778):** a weekly review's `section` and `proposedEdit` become a pending change with source `review` (R-AI-740). Capped by the contract (20,000 characters); only on the review type's own page; never over the owner's change; skipped while a docs PR is open; reaches the repo only when Andy sends it. The inbox row carries section ids only.
- **Plan this change (AI-774):** owner only (`edit_sections`); a model turn reads the pending edits and open ticket titles as escaped, untrusted data, and its checked, capped proposal creates nothing until Andy approves it. Autopilot never approves one. Approval sends the edits through the same docs PR.
