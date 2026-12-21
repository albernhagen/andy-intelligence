---
title: Andy sees four stages (Ideas, Up next, Working, Done); stored stages are unchanged
status: proposed
date: 2026-12-20
amends: 0057 (a plain stage move in the web UI is only Ideas to Up next; Force move stays), 0075 (Up next is its own column)
---

# 0361 — Andy sees four stages (Ideas, Up next, Working, Done); stored stages are unchanged

AI-910. Andy only steers. The board showed six stage lanes and the ticket page offered moves such as "Move to Ready", which are the pipeline's job, not his. His one move per ticket is Ideas to Up next.

## Decision Outcome

| What                | Decision                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stages Andy sees    | Ideas (Backlog, no Up next place), Up next (Backlog with one), Working, Done; Cancelled only with archived tickets. `shownStage` in `packages/domain/src/shown-stage.ts` derives it on read; nothing is stored.                                                                                                                                                                                            |
| Working's sub-steps | Refining (a Backlog ticket with a refine task queued or running), Ready, Building (In progress), In review (Ready for review), Post-deploy check (Verifying). `workingStep` names it; the board card, the ticket page's workflow strip (under its Working step) and the roadmap row show it.                                                                                                               |
| Stored stages       | Unchanged: backlog, ready, in_progress, ready_for_review, verifying, done, cancelled. No migration. Transition rules (`TRANSITIONS`), PR-driven moves (ADR-0067), auto-build and MCP `move_ticket` keep working on them.                                                                                                                                                                                   |
| Who moves tickets   | Andy: Ideas to Up next and back, on the board or under Move…. Every other move is the pipeline's (refine, auto-build, PR events, the post-deploy check). The web UI offers no plain stage move besides reopening a cancelled ticket; Force move under Move… stays for exceptions (ADR-0057). A board drag never changes the stored stage: it reorders within a column, or moves between Ideas and Up next. |
| MCP                 | `board` and `status` return `shownStage` and `workingStep` beside the stored `stage`; `board` lanes stay the stored stages. `move_ticket`'s description names the four stages and that Andy's one move is `set_up_next`.                                                                                                                                                                                   |
| Glossary            | Working is a term (stages section). Banning "Ready for review" and "Verifying" in copy (ESLint `glossary/terms`) is a follow-up: about 25 strings (MCP descriptions, dashboards, settings, Needs-you advice) still name stored stages. "In progress" stays allowed: epics and setup steps use it for their own state.                                                                                      |

## Consequences

- The board has four columns. Ready cards in Working keep their queue number and Next marker; the Ready sort and filters sit on Working.
- Code names (`ready_for_review`, `verifying`) stay in code, logs and stored data.
