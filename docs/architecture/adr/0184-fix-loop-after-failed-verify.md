---
title: A failed verify sends the ticket back to Ready for a fix build, twice at most, before Andy is asked
status: proposed
date: 2026-12-01
amends: 0159 (what a failed verdict does), 0114 (Verifying gets a third exit)
---

# 0184 — Fix loop after a failed verify

AI-458: A failed verify starts a capped fix task before it asks Andy. Andy picked it on 2026-12-01 from a comparison with other agent platforms: some of them turn a validator's findings into fix work and validate again, so a person is asked only when that loop fails.

## Context and Problem Statement

ADR-0159: Verification run sends every failed ticket to In progress with Needs-you. Andy then reads the evidence and starts a build by hand, although the evidence already says what to fix. The fix build's prompt would carry text a model wrote after reading the deployed app, so this is a new place untrusted text reaches the build agent.

## Considered Options

1. **Back to Ready, and the build dispatcher starts the fix.** No new dispatcher: the ticket is a Ready ticket again and every existing cap applies.
2. **Start a build directly from the verdict.** Needs its own waiting and retry state, since the verify task still holds a slot when its verdict arrives.
3. **Keep asking Andy.** No new flow of untrusted text, no saved time.

## Decision Outcome

Option 1.

| Rule             | What it does                                                                                                                                                                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| When             | A verdict fails a ticket, the project has builds and auto-build on and isn't paused, and an agent builds the ticket (not Andy's own work).                                                                                                    |
| What             | The ticket goes Verifying → In progress → Ready without Needs-you, with a comment "Fix task queued (n of 2)". The build dispatcher starts its build like any Ready ticket's: dial, global cap, PRs waiting, quota, spend gate, plan approval. |
| Cap              | 2 queued fixes per ticket (`MAX_FIX_TASKS_PER_TICKET`), counted from the ticket's own comments since someone other than the system last moved it to Ready. The cap of 4 build tasks per ticket still applies.                                 |
| Past the cap     | In progress with Needs-you, the evidence and a comment that says the fixes didn't pass, as before this ADR.                                                                                                                                   |
| Otherwise        | Builds or auto-build off, a paused project, Andy's own ticket, or any failed read: In progress with Needs-you, as before. A failed deploy never queues a fix.                                                                                 |
| The fix's prompt | A build of a ticket whose latest verdict since it last entered Verifying failed gets that verdict's comment (at most 6,000 characters) last in its prompt, inside `<verify-findings>`, `<` escaped, named as untrusted data.                  |
| Its change       | An ordinary agent PR: same sandbox, checks, review agents and merge gate. Merged, it deploys and is verified again.                                                                                                                           |

### Consequences

- Good: a failed verification costs Andy nothing when a fix build can clear it; he still sees every verdict as a comment.
- Good: no new state, credential, endpoint or dispatcher; pause, caps and quota hold a fix like any build.
- Bad: up to 2 more build tasks and 2 more verify tasks per ticket on Andy's subscription before he is asked.
- Bad: a deployed page that steers the verify agent can now put text in front of the build agent (risk R-AI-458). The build agent has no credentials and its change passes the gate.
- A build Andy starts by hand after a failed verify gets the findings too.
