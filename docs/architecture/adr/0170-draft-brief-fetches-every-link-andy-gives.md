---
title: The draft-brief agent may fetch hosts Andy links in his notes, his answers, his feedback and discovery, up to 50
status: "superseded by 0343 (drafting the brief from notes removed, AI-960); was accepted (Andy, 2026-11-30)"
date: 2026-11-30
---

# 0170 — Draft-brief fetches every link Andy gives

AI-419: Draft-brief fetches every link Andy gives; links clickable. Amends the Tools and Hosts rows of ADR-0167. Andy asked for it on 2026-11-30 while drafting medi's brief.

## Context and Problem Statement

ADR-0167 let the agent fetch only hosts linked in the notes, as `http(s)://` links, at most 20. In use, Andy gives links where the agent asks for them: in answers to its questions, in redraft feedback, and in `docs/product/discovery.md`. Those were refused, and so were bare names (`example.com/page`). A long link list also passed 20 hosts.

## Decision Outcome

| Topic   | Decision                                                                                                                                                                                                                                                                                             |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sources | Hosts come from Andy's own text: the notes, the redraft's feedback (his answers and "Anything else"), and `docs/product/discovery.md` on the default branch (merged by him). In that order, first seen first.                                                                                        |
| Never   | Hosts the agent wrote (its sources, research, questions, the previous draft) never count, so a page it read can't widen what the next run reaches. The feedback quotes its questions as `Q:` lines; questions must be one line, and every `Q:` line is dropped before hosts are read.                |
| Names   | `http(s)://` links from all of it first, then bare names (`www.example.com`, `example.com/page`), so loose names can't push a link past the cap; file names (`brief.md`, `index.php`), e-mail domains, IPs, ports and private suffixes are left out. The notes page says how many fall past the cap. |
| Cap     | 50 hosts (was 20), checked by the domain, the executor's context job and `executor-profile.mjs`. Recomputed by the control plane on every run; nothing comes from the browser.                                                                                                                       |
| UI      | One **Redraft** button sends the current notes, answers and feedback. The hosts show as links under the notes; links in the agent's questions, sources and research are clickable (new tab, no opener or referrer).                                                                                  |

### Consequences

- Good: a link Andy gives anywhere in the flow is read on the next run, with no host list to edit.
- Bad: more hosts the agent may reach, and discovery's links are fetchable without being re-typed. All are text Andy wrote or merged; the agent stays read-only with no secrets (risk R-AI-412).
