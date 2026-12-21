# Markdown everywhere

All free text in the web app renders as markdown (AI-543): ticket descriptions, comments, questions and answers, drafts (refine, epic breakdown, plan change), briefs, chat, release notes, Needs-you reasons and next steps. `` `code` ``, **bold**, lists, tables and links format instead of showing raw.

**How it works:** the web app renders free text in the browser with one shared component, `Markdown` or `InlineMarkdown`, using `remark-gfm`. Stored text stays as typed; only the display changes.

**How to use:** write markdown in any text box; press **Preview markdown** to check it before sending.

- **One renderer:** `Markdown` (blocks) and `InlineMarkdown` (one line: code, emphasis, links; blocks flatten) in `apps/web/src/components/Markdown.tsx`. Titles on cards and buttons use `InlineMarkdown noLinks`, so no link nests inside a link.
- **GitHub-flavoured:** tables, strikethrough, task lists, bare URLs as links (`remark-gfm`). Chat and typed notes keep single line breaks (`breaks`).
- **Safe:** no raw HTML (shows as text), no image loads, only http(s)/mailto links, new tab, host shown; ticket keys link in-app ([threat model](../security/threat-model.md), SPA row).
- **Inputs:** multi-line free-text boxes (`MarkdownTextarea`) have **Preview markdown** / **Edit markdown** under them; the description editor keeps its Write / Preview toggle.
