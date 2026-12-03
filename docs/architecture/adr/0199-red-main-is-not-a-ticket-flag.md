---
title: "A red default branch shows on What's next, not as a Needs-you flag on the held PR's ticket"
status: proposed
date: 2026-12-03
amends: 0154 (its cap: one Needs-you note past 30 minutes)
---

# 0199 — A red main is not a ticket's Needs-you flag

AI-505. Andy, 2026-12-03, on AI-485's panel ("Waiting for you: its PR couldn't merge"): "is that it? do i need to update the ticket? can you always try to deep link me to where i solve the problem?" Main was red (fixed by PR #552); nothing on AI-485 needed him.

## Context

ADR-0154 flags the queue head's ticket Needs-you once main has been red over 30 minutes. The cause is the repo's default branch, not the ticket: the flag sent Andy to a ticket he couldn't fix, with no link to the failing checks, and it stayed after main went green.

## Decision Outcome

| Topic       | Decision                                                                                                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ticket      | Past the cap the queue writes one comment on the head's ticket naming the checks. No `needsAttention`, no `needsYouReason`.                                                               |
| What's next | While a repo is held past the cap, `nextActions` shows `main_red` ("Merges held: the default branch of o/r is red"), the failing checks and PRs waiting, linking main's red tip's checks. |
| Links       | A `NextAction.href` may be an https URL as well as a web path, for steps done on the code host.                                                                                           |
| Parity      | MCP `next_actions` returns the same action; MCP `status` keeps `mergeHolds`.                                                                                                              |

Everything else in ADR-0154 (the hold, the paused caps, the release) stands.

## Consequences

- A red main no longer adds to the Needs-you count or the Needs-you email. Threads fix main on their own; if it stays red, Andy sees it on the board's What's next with one click to the checks.
