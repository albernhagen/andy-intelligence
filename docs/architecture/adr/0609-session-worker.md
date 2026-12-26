---
title: A session can hold a ticket as its worker
status: proposed (AI-1267; accepted when Andy merges its PR)
date: 2026-12-26
amends: 0082 (a fourth resolved worker, `session`, that only a ticket's own pick sets)
---

# 0609 — A session can hold a ticket as its worker

AI-1267. A project session (a Claude Code conversation that builds a ticket by hand and opens its own PR) had to set the ticket's worker to `me` so auto-build wouldn't start a second build. The board then showed the ticket as Andy's ("Mine · waiting on you") though nothing waited on him. Andy: nothing should be assigned to him.

## Decision

- **One new worker value, `session`.** `overrides.assignee` and `WorkerChoice` accept it; `resolveWorker` returns it. A project's default worker stays `agent`, `me` or `ask` (`DefaultWorker`).
- **Nothing builds it.** `isDispatchable` is false, so auto-build and Start build refuse it, and the stall repair starts and flags nothing for it (the stall check still reports it); the dispatcher's reason is `session_held` ("A session is building it"). A hand move to In progress is allowed, as for Andy's own tickets.
- **Nothing flags it to Andy.** It is never "Mine", "Waiting on you" or Needs-you; the views count it with the agents' work.
- **Who sets it.** MCP `set_worker` and the API, under the same owner check as every other pick. The web ticket page shows it read-only, with "Hand back to the agent". An epic can't be held: its pick would hold every child.
- **It ends on its own.** When the ticket reaches Done, or its PR merges and moves it to Post-deploy check with no other PR of the ticket open, the pick clears and the ticket follows its epic or project again.
- **An abandoned hold has no timer.** Sessions are Andy's own conversations, so a hold is as open-ended as his `me` pick. It still shows: the ticket page names the session, the Agents view lists it, and the hourly stall check records an idle In progress or Ready for review ticket on the dashboard and digest (only the repair skips it). A session PR closed unmerged flags Needs-you as for any ticket: the work stopped, and someone must pick it up.

## Considered options

| Option                                    | Cost                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------ |
| **A `session` worker value (chosen)**     | One enum value and a few checks; additive to stored tickets                    |
| Keep `me` and hide session tickets in UI  | The UI can't tell Andy's work from a session's; every view needs a second flag |
| A separate "held by session" ticket field | A second field that must agree with the worker; two places to clear on merge   |

## Consequences

- Good: a session's ticket no longer reads as Andy's; auto-build still never starts a duplicate build.
- Bad: a build already in flight isn't stopped when a session takes the ticket (out of scope, as for `me`).
- Managed projects: the value works on every project with no setup.
