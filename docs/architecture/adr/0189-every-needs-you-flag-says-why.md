---
title: Every Needs-you flag stores why and what to do; the system can't flag without one
status: proposed; amended by 0265 (no write may drop a reason and leave the flag)
date: 2026-12-02
---

# 0189 — Every Needs-you flag stores why and what to do

AI-473: Every Needs-you flag says why and what to do, not only failed tasks. Andy, 2026-12-02, on AI-423: Claude chat gateway behind the spend caps: "Opening the ticket it is not clear why am I needed or what I need to do", then: "Nothing should ever move to requiring my attention without clear steps and action or asks."

## Context and Problem Statement

ADR-0177 stored a reason only when an agent task failed. About 25 other places flag a ticket (`needsAttention`): the 2-hour Verifying watchdog, dispatch caps, CI fix and sync caps, the merge queue, verify results, night launches, questions, plans. They wrote a timeline comment, or nothing. AI-423 was moved into Verifying by hand after its PR merged, so no verify task ran; the watchdog flagged it and the ticket page said only "Waiting for you".

## Decision Outcome

| Topic          | Decision                                                                                                                                                                                                                                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stored field   | `Ticket.needsYouReason` becomes a union on `kind`: ADR-0177's run reason, or `system`: `cause`, `note` (the timeline comment's words, at most 600 characters, without a leading "Needs you: "), `at`. Additive: older documents parse as before.                                                                                                         |
| Causes         | `NeedsYouCause` in contracts: `questions`, `plan_review`, `not_ready`, `verifying_stuck`, `verifying_moved_by_hand`, `verify_failed`, `verify_cap`, `deploy_failed`, `refine_cap`, `build_cap`, `start_failed`, `fix_cap`, `sync_cap`, `pr_closed`, `merge_hold`, `merge_failed`, `plan_rejected`, `epic_sync`, `night_skipped`, `night_report`, `todo`. |
| The rule       | `applyTicketChange` and `buildTicket` (every adapter) refuse a write by `system` or an `agent:` actor that sets `needsAttention: true` without a reason. A person may still flag by hand. The shared contract suite tests it.                                                                                                                            |
| Writers        | `flagForAndy` (comment + stored reason) and `TicketService.flag(…, why)`, `questionsFlag`, `systemReasonOf` in `packages/domain/src/needs-you-reason.ts`. Every flag site uses one of them.                                                                                                                                                              |
| Words          | `needsYouAdvice` gives each cause a headline and a next step (`CAUSE_ADVICE`), and `move: "done"` where moving to Done settles it (Verifying). A flagged Verifying ticket with no stored reason (flagged before this) reads as `verifying_stuck`.                                                                                                        |
| Verifying      | The watchdog says whether the ticket entered Verifying by hand (no deploy watch or verify task checks it) or by a merge (check the deploy).                                                                                                                                                                                                              |
| Where it shows | Ticket page "Why it needs you" box (with "What to do" and a Move to Done button), the inbox row and card, the status line, the Needs-you email and MCP `status` / `list_needs_me` (`needsYou.kind`, `cause`, `move`). Questions and a waiting plan keep their own cards.                                                                                 |

### Consequences

- Good: no system flag reaches Andy without a why and a next step; a new flag site that forgets fails its tests.
- Good: AI-423's case reads "Moved to Verifying by hand, so no verify task checks it" with Move to Done.
- Bad: the refusal throws at the flag write. A missed site would fail loudly in production instead of flagging silently; all known sites are migrated and tested.
- Bad: a note can quote outside names (check names, PR titles in errors): stored cut, shown as plain text only, as ADR-0177's reason.
