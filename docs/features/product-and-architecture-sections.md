# Product and architecture sections

Each project's Product and Architecture pages are made of fixed sections read from its repo's default branch (AI-738, ADR-0272). The pages themselves come with AI-739; this is the read they use.

| Page         | Sections                                                                                             |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| Product      | Overview and vision, Users, Goals and non-goals, Features, Glossary, Open questions, Future ideas    |
| Architecture | Overview, Components, Data, Outside services, Decisions, Constraints and quality bar, Open questions |

**Where each lives:** by default one file per section in `docs/product/` and `docs/architecture/` (decisions: the `docs/architecture/adr/` folder, listed). A repo can move any section with `docs/sections.json`: `{ "sections": { "product.users": "docs/product/brief.md#users-and-business" } }`. A path is a markdown file under `docs/`, one heading in one (`#` and the heading's GitHub anchor, ASCII; a repeated heading takes `-1`, `-2`) or a folder under `docs/` (trailing `/`). Nothing outside `docs/` can be mapped. An invalid map is ignored and its problem shown. This repo's map points at the brief, `ARCHITECTURE.md` headings, `docs/features/`, the glossary and the ADRs.

**What a read returns:** per section its path, `present` or `missing` (missing: empty, with the path it would be written to), its markdown or a folder's file names, whether it was cut (20,000 characters, 500 entries), and when it was last confirmed (by a merged PR, a review or Andy; null until written: a merged docs PR confirms its sections by Andy), its pending change (`pending`), and the page's open docs PR (`pullRequest`). A Features folder also returns `features` (per doc: title, what it does, How to use line, `wellFormed`) and a Glossary folder `glossary` (groups and terms in the glossary's order, read from its subfolders; its own README is not read), each with `skipped`: files that couldn't be read or parsed (AI-1010). At most 200 files per folder, parsed docs reused 10 minutes. MCP `read_sections` leaves out the feature rows (about 175 KB here) and keeps the file list.

**How it works:** the API reads each section from the repo's default branch, following `docs/sections.json` when present, and caches it a minute. Edits are stored as pending changes and sent to the repo as one docs PR from the App.

**How to use:** `GET /api/projects/<project>/sections/product` or `/architecture`; MCP `read_sections` (`project`, `page`). Anyone with access to the project; cached a minute. Section text is untrusted repo content.

## Editing in place (AI-740, ADR-0286)

- **Save:** Edit on a file or heading section opens its markdown; Save stores it as a pending change (one per section, a later save replaces it), shown in place marked Pending, with Discard. Nothing is written to the repo yet. Folder sections (decisions) are edited in the repo.
- **Send:** the page bar's **Send as one PR** opens one docs PR from the App holding every pending change (branch `docs/<project>-…`). While it is open, a later save or discard is committed on it; discarding the last change closes it. The bar links the PR and says who merges it: the project's merge mode, or Andy when a changed file is on a kept path or Autopilot sent it.
- **Merge:** when the PR merges, its pending changes clear and their sections read "confirmed … by you" (Andy). Closed unmerged, the changes stay pending for the next send.
- **Limits:** owner only; 20,000 characters per section, 100,000 for all pending changes, 5 docs PRs an hour.
- **How to use:** `PUT /api/projects/<project>/section-changes/<section>` (`{ "markdown": … }`), `DELETE` the same to discard, `GET /api/projects/<project>/section-changes`, `POST .../section-changes/send`; MCP `edit_section`, `discard_section_change`, `list_section_changes`, `send_section_changes`.

## Weekly review fixes (AI-778)

- **Proposal:** the weekly architecture and product reviews may set `section` and `proposedEdit` (the section's whole corrected markdown, at most 20,000 characters) on a stale-docs or scope-drift finding. The control plane stores it as a pending change marked `review`, on a section of the review's own page. One per section, worst finding first. It never replaces a change Andy or a chat saved, and waits (is skipped) while a docs PR is open. A refused or failed proposal is logged and never fails the review.
- **Covered elsewhere (AI-1298):** when a section looks missing only because another doc under `docs/` already covers it (medi keeps its components under a heading of `docs/architecture/overview.md`), the finding sets `mapTo` to that doc's path instead of copying the text. No pending change is stored for the section, an earlier review copy of it drops, and the finding's evidence ends with the `docs/sections.json` entry to add (`"architecture.components": "docs/architecture/overview.md#components"`). Andy adds it in the repo; the path must be under `docs/` or the result is rejected.
- **Reason and base (AI-1289):** each pending change keeps `base`, the section's default-branch text when it was saved (cut at the 20,000-character read cap; null when the section had no text), and a review fix keeps `reason`, its finding's title (at most 300 characters). A proposal that is already the section's text is not stored.
- **On the page:** a pending change shows as a line diff against the section's current text (`-` removed, `+` added), a review fix with "Weekly review: <reason>" on top; **Show full text** renders the new text.
- **Never stale:** a review fix drops on its own when a page read finds the section changed on the default branch since it was written, or already holding the fix; and when the next weekly review of that page finishes without proposing it again. Only fixes saved before the page's cached read count, and nothing drops while a docs PR is open. An owner's, chat's or first-fill change is never dropped: when its section changed on the default branch since it was saved, the page marks it **Out of date** and says Send would replace the newer text. Changes stored before AI-1289 have no base and are never judged stale.
- **Inbox:** one row per project ("N proposed doc fixes", under Answer and approve; MCP `list_needs_me` `sectionProposals`, each section with its `reason`), however many sections. It lists each section with its reason, linking to the section on its page, where Andy reads, edits, discards or sends the fixes as one PR. Nothing reaches the repo until he sends it, or Autopilot does (next line).
- **Autopilot sends Architecture fixes (AI-1415, ADR-0709):** with Autopilot on, it sends the fixes as one docs PR when they are the only pending changes and all on Architecture sections other than Decisions. The PR (branch `docs/<project>-autopilot-…`) waits for Andy's merge in every merge mode, and the page bar says so. Undo is in Settings → Automation. Otherwise the row stays his and "Why you" says why ([Autopilot](autopilot.md)).
- **State page:** "Not confirmed in 30 days" lists written sections whose last confirmation is older than 30 days, or that were never confirmed.
- Review text is untrusted data: capped by the contract and shown as plain text; the row shows section titles and reasons, never the proposed text.

## First fill (AI-741, ADR-0297)

- **What:** a read-only agent task (`platform/procedures/first-fill.md`) reads the repo, the brief, the architecture docs and the ADRs, and drafts every empty section: a file or heading under `docs/` with no text and no pending change. Folders (decisions) are never drafted, and a section with text is never changed.
- **When:** on its own once per project, after a commit to the default branch, when sections are empty (not while the project is paused). The project's agent-tasks-at-once dial, the global cap and the spend caps apply; a refused start is tried again on the next commit. Managed projects get it too.
- **Result:** each draft lands as a pending change (source `first_fill`) and waits on the page. Nothing is sent on its own: read the drafts, edit them if needed, then press **Send**, which opens the docs PR. The task's run summary names what it drafted and skipped.
- **On the pages:** "Draft empty sections" while sections are empty and no task runs; while it runs, the bar says so; failed, it says why with **Start again**.
- **How to use:** `POST /api/projects/<project>/first-fill` (owner only); MCP `start_first_fill` (`project`). The page read (`read_sections`) carries the last task as `firstFill` (`running`, `succeeded` or `failed`, with its message).
