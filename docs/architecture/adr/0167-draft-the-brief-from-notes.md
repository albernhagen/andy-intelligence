---
title: Draft the brief from Andy's notes with a read-only agent that may fetch only the hosts his notes link
status: "superseded by 0343 (drafting the brief from notes removed, AI-960); was accepted, amended by 0170, 0198"
date: 2026-11-30
---

# 0167 — Draft the brief from notes

AI-412: Draft the brief from notes and links. Andy chose the fetch scope on 2026-11-30.

## Context and Problem Statement

The brief step (ADR-0053, AI-373) asks for short answers. For many projects Andy has a long list of ideas, links and docs. Pasting it all into short fields loses most of it, and nobody reads the links. He wants an agent to explore them and draft the brief with him.

## Decision Outcome

| Topic  | Decision                                                                                                                                                                                                                                           |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task   | A project-level agent task, `draft-brief` (`platform/procedures/draft-brief.md`), started by the owner (`POST …/brief/draft/agent-task`, MCP `start_draft_brief`). Strong tier, 60 turns, 45 minutes, one in flight, no retry.                     |
| Input  | Andy's notes (≤ 60,000 characters), optional feedback (≤ 4,000) with the stored draft for a redraft. Untrusted data in the prompt, JSON-escaped with `<` escaped; over the run's prompt cap, a redraft drops the old research, then it is refused. |
| Tools  | Read, Glob, Grep, and `WebFetch(domain:<host>)` for each host of an `http(s)` link in the notes: at most 20, public DNS names only (no IPs, ports, user info or private suffixes). No host: WebFetch denied. No Bash, WebSearch, Task.             |
| Hosts  | Taken from the notes when the task starts, kept on the run (`fetchHosts`), served in its context, checked again by the executor's context job and by `executor-profile.mjs`.                                                                       |
| Result | `BriefDraftOutput`: every brief answer (empty when unsettled), a research summary (≤ 20,000 characters), sources, questions. Stored on the project as `briefDraft` until a brief PR is opened with it; a failing result fails the run.             |
| Use    | The brief form fills from the draft when Andy chooses; he edits and proposes as before. The brief PR also adds `docs/product/research.md` from the draft. Nothing merges without Andy.                                                             |

### Consequences

- Good: big inputs are explored and kept (the research file), while the brief stays within its word budget; a short project skips the notes page.
- Bad: a fetched page can try to steer the agent. It holds no secret, can't write, can reach only hosts Andy wrote down, and only returns a draft he reviews (risk R-AI-412).
- Private pages (sign-in) can't be read; the agent lists them as not read and Andy pastes their text.
