---
title: A verify verdict that checked no criterion records "deployed, not verified", and projects whose verdicts check nothing skip the task
status: proposed; skip rule superseded by 0270 (a health check after every deploy, and a post-deploy check only for tickets with a criterion it can see without signing in)
date: 2026-12-08
---

# 0239 — Verify says "not verified" when it checked nothing

AI-668: Verify says "not verified" when it checked nothing (epic AI-667, from the Dec 8 harness audit). Supersedes the rule in `platform/procedures/verify.md` step 5 that a ticket with every criterion skipped passes (Andy, 2026-11-26; ADR-0159 left it there).

## Context and Problem Statement

The verify task (ADR-0159) runs read-only with WebFetch of the deployed host, no sign-in, no shell. On project AI, of 177 verdicts from Dec 1 to Dec 8, about 169 checked no criterion: the UI and MCP need sign-in, and much else is internal. Each passed, so Done read as verified when nothing was. Verify tasks were 150 of 194 agent tasks in that window.

## Decision Outcome

| Topic               | Decision                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket verdict      | `pass`, `fail` or new `unverified`: no criterion `pass` or `fail`. The release verdict stays pass/fail; unverified doesn't fail it. Procedure step 5 and `verify.schema.json` say so; one entry per criterion, never folded.                                                                                                                                                                                          |
| Decided by criteria | `ticketOutcome` (contracts) derives the outcome from the criteria, whatever the agent wrote. An older `pass` with nothing checked parses and reads as unverified.                                                                                                                                                                                                                                                     |
| Stored              | `Ticket.verification`: `verified` or `not_verified`, set only by the system's verdict move to Done; any stage move clears it (`applyTicketChange`); the REST patch can't set it. `DeploymentVerification.checked`: criteria the verdict checked. Both additive, null on older documents.                                                                                                                              |
| Unverified ticket   | Moves to Done (the change is deployed) with the reason "Deployed, not verified" in history and the verdict comment. Not flagged Needs-you: nearly every ticket would be, and there is nothing Andy must do. Status line "Done · deployed, not verified" (not the success tone); the workflow strip names the next step: check it on the deployed app if it matters. MCP `status` returns the field and the same line. |
| Skip                | A project's last 3 verdicts on that environment each checked nothing and the newest is under 24 hours old: no task starts. The deployment's verification is `skipped` with why; its tickets go to Done, not verified, with a comment. After 24 hours or 5 skipped deployments one task runs, so a change is noticed within a day (risk R-AI-668).                                                                     |
| Managed projects    | The procedure and schema come from the platform commit (ADR-0054) and the rule runs in the control plane: no per-repo step.                                                                                                                                                                                                                                                                                           |
| Not changed         | A signed-in test identity on a dev environment (AI-210). A failed criterion or test still fails the ticket.                                                                                                                                                                                                                                                                                                           |

### Consequences

- Good: Done no longer claims a check that didn't happen; most verify spend stops while nothing can be checked.
- Good: a project whose app becomes checkable (a public page, AI-210) gets a task again within 24 hours.
- Bad: during a skip window a ticket whose criteria could have been checked goes unchecked; it reads "not verified", never "verified".
- Bad: a skipped deploy gets no reachability check either. Accepted: a failed deploy still sends its tickets back (ADR-0159), and on AI the task's reachability step had passed whenever the deploy succeeded. A non-agent probe of the URL is left for a follow-up if one is wanted.
- Bad: the skip learns from history, not the criteria text: the first 3 deploys of a project still pay for tasks.
