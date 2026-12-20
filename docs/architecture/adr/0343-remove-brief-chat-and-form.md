---
title: Remove the brief form, brief chat, brief drafts and brief questions; the Product page writes the brief
status: accepted
date: 2026-12-20
supersedes: 0167 (draft the brief from notes), 0170 (draft-brief fetch hosts), 0174 (brief chat), 0198 (brief draft questions)
amends: 0053 (the brief is written from the Product page, not submitted as onboarding answers), 0171 (one chat step fewer)
---

# 0343 — Remove the brief form, brief chat, brief drafts and brief questions

AI-960, epic AI-764 (Simplify the product around steering). The brief had its own way in: a four-page form on the setup path's brief step, a notes page that started a `draft-brief` agent task, a brief chat, the draft's questions and a PR per submit or edit. Since AI-744 the brief is the top of the Product page, and its docs PR rewrites `docs/product/brief.md` from the sections it draws on. First fill (AI-741, ADR-0297) drafts those sections from the repo. Two ways to write one file were one too many.

## Decision Outcome

- **The brief's writes go from the web, API and MCP.** The setup step's form, notes page, chat and draft panel; `POST …/brief`, `POST …/brief/edit`, `…/brief/chat`, `…/brief/draft`, `…/brief/draft/agent-task`, `…/brief/draft/answers`, `…/brief/draft/redraft`; MCP `submit_brief`, `edit_brief`, `brief_chat`, `brief_chat_reset`, `start_draft_brief`, `brief_draft`, `answer_brief_question`, `redraft_brief`. The daily digest no longer lists brief draft questions.
- **Two reads stay.** `GET …/brief` (MCP `brief_status`) says whether the brief is on the default branch, for the setup path; `GET …/brief/current` (MCP `read_brief`) returns the file and its answers. Discovery's answers no longer pre-fill anything.
- **The Product page writes the brief.** The setup path's brief step links the Product page: Draft empty sections, edit, Send. A repo with no brief gets one from the sections that feed it, under a `# Project brief` heading.
- **Stored data still reads.** `draft-brief` and `brief-chat` stay in `RunStep` and are retired (`RETIRED_STEPS`), so old runs and routing configs load and settings no longer list them. A project storing `briefDraft` or `briefChat` loads with the fields dropped. The chat shape the refine, section and plan chats store is now `StoredChat` (`stored-chat.ts`); fetch hosts live in `fetch-host.ts`.
- **The executor keeps its `draft-brief` entry for now.** `platform/procedures/draft-brief.md`, its schema and the executor profile's entry are kept paths Andy merges; nothing starts the step, and a follow-up removes them.

## Consequences

- One agent task, one chat step, eight MCP tools, nine routes and the setup form fewer.
- A new project's brief comes from the Product page; until its docs PR merges, the plan step waits, as before.
- `RETIRED_STEPS` also covers `milestone-chat`, which AI-959 left listed in settings.
