---
title: Urgent tickets take the next free agent task slot in their project
status: proposed (accepted when Andy merges AI-1151's PR)
date: 2026-12-23
amends: 0058 (board order is the priority), 0298 (queued starts oldest first)
---

# 0517 — Urgent tickets take the next free agent task slot in their project

AI-1151. Board order is the priority (ADR-0058), but each dispatcher reads its own order: refine reads Up next rank, build reads Ready rank, Andy's queued starts go oldest first, and waiting fix tasks go in the order their PRs are read. A ticket Andy needs now had no single way to jump all of them. Andy chose a flag he sets per ticket, also settable over MCP.

## Decision

| Topic   | Decision                                                                                                                                                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Field   | The ticket gets `urgent` (boolean, default off; older documents read as off). Only the owner changes it (`mark_urgent`): ticket page, REST PATCH, MCP `edit_ticket`. Agents and Autopilot can't.             |
| Order   | Inside one project, each dispatcher puts urgent tickets first and keeps its own order inside each group: queued starts, refine's Up next, the Ready lane (and its dry run, `list_ready`), waiting fix tasks. |
| Slot    | When a slot frees, an urgent refine is tried before the build dispatcher, so a non-urgent build can't take it. Andy's queued starts still go first: each is a start he asked for.                            |
| Limits  | Blockers, file overlaps and leases, epic limits, caps, quota and pause apply as before. Running tasks are never stopped. Other projects' order is unchanged.                                                 |
| Waiting | An urgent ticket that can't start is passed over for the next. Board → In flight → Waiting to start lists it first with an Urgent marker and why it waits; a cap or quota shows in the line above the list.  |

## Considered options

| Option                                   | Why not                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Rank alone (drag it to the top)          | Refine, build, queued starts and fixes each use a different order; rank reaches only the board's lanes             |
| Derive urgent from a question's urgency  | Questions carry urgency, tickets don't; Andy wanted a flag he sets                                                 |
| An urgent pass of every dispatcher first | Doubles the build dispatcher's reads on every dispatch event; refine's urgent pass stops after at most three reads |
| Stop a running task for an urgent one    | Out of scope; wastes the running task's spend                                                                      |

## Consequences

- Good: one switch moves a ticket ahead in every dispatcher of its project.
- Bad: the urgent refine pass costs up to three more reads per dispatch event (the project, its tasks in flight and, with a refine slot free, Up next). Many urgent tickets at once fall back to rank among themselves.
