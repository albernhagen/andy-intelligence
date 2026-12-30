---
title: Ticket-order questions are recognised by what they leave out, not by their wording
status: proposed (AI-1419; accepted when its PR merges)
date: 2026-12-30
amends: 0683 (Autopilot takes ticket-order answers, small spends and close-only decisions)
---

# 0691 — Ticket-order questions are recognised by what they leave out

AI-1419. Two hours after ADR-0683 deployed, new MEDI questions that only ordered work still reached Andy: "If MEDI-354 has not merged when MEDI-474 is built, should this ticket create the adapter itself?" and "should MEDI-496 wait for it and for MEDI-495 to merge?" (rated `facts`). Each round of phrase matching missed the next wording.

## Decision Outcome

| What         | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ordering     | A question that names a specific ticket key or PR number, and has no merge-policy word (agents, bots, Andy, owner, review, approval, checks, CI, green, red, auto-merge, by hand, allowed, policy, mode, queue, gate, rules, PRs, without, bypass, skip, force, Dependabot, protected, kept, main branch), only orders work: its merge words don't hold it. The ADR-0683 phrase rules still apply to other questions. Every other keyword (security, access, spend, goals) still holds it. |
| Wait answers | When such a question's recommended answer only waits ("Wait for …", "Block on …", "Hold until …"), it is taken even if refine rated it `facts`: waiting only delays the build, and which ticket adds a piece is something the build finds out. `spend` and `trust` still hold.                                                                                                                                                                                                             |
| Unchanged    | Merge-rule phrases anywhere, tasks for Andy, caps, Undo.                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### Consequences

- Good: ticket-order questions clear whatever their wording, including rows already waiting.
- Bad: a question naming a ticket that asks about merging without any policy word ("Can MEDI-5 merge now?") is taken. Taking it merges nothing: the merge gate and merge mode still judge every PR.
- Risk: [R-AI-1015](../../security/risks/R-AI-1015.md).
