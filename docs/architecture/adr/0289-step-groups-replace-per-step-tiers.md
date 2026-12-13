---
title: Models sets one tier per step group (chat, planning, building, reviewing); the per-step tiers and the inline-or-agent choice go
status: proposed (accepted when Andy merges AI-777's PR)
date: 2026-12-11
supersedes: 0207 (inline or agent per step)
amends: 0050 (step to tier mapping), 0175 (what a project's routing holds)
---

# 0289 — Step groups replace per-step tiers

AI-777 (design: `docs/spikes/AI-765.md`, "Autonomy and Models"). Models listed 24 steps, each with its own tier, plus an inline-or-agent toggle for six steps. Andy changed a handful of them; the rest was noise on the page and in MCP.

## Decision Outcome

- **Routing stores `groups`, not `steps`.** Four groups, one tier each (`StepGroup`, `STEP_GROUP_OF` and `stepTierOf` in `packages/contracts/src/entities/routing.ts`):

  | Group     | Steps                                                                                                                                       | Default |
  | --------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
  | chat      | chat, refine-chat                                                                                                                           | strong  |
  | planning  | refine, plan-project, ideate, plan-epic, draft-brief, brief-chat, plan-chat, ideate-chat, milestone-chat, epic-chat (and history-only plan) | strong  |
  | building  | build, fix, sync                                                                                                                            | by_size |
  | reviewing | review, verify, summarize, the three weekly reviews, summary-chat (and retired milestone-review)                                            | strong  |

  Every step runs on its group's tier. There is no per-step override.

- **Stored configs upgrade on read.** A document with `steps` and no `groups` reads with each group set to its steps' most common tier (steps it lacks count at the tier they read as before). A tie goes to the group's default if it is among the tied tiers, else to the first in By size, Frontier, Strong, Fast, Cheap order. The next save writes `groups` and drops `steps`.
- **The inline-or-agent choice goes** (supersedes ADR-0207). A step Andy starts in the web app always runs as one direct Claude turn when chat is on; with chat off its agent task still runs, as before ADR-0207. Stored `modes` are dropped on read. The REST save takes `groups`; MCP `set_setting` takes `groupTier` (`{group, tier}`); `stepTier` and `stepMode` are gone.

## Consequences

- One tier picker per group on Models; the setup path's routing summary shows the same four groups.
- A step that needs its own tier can't have one. If that need comes back, it is a new, additive field.
- The default for a never-saved global moves refine, review, verify and summarize from fast to strong, per the design. Stored configs keep what their majority had.
- An old routing change that edited `steps` or `modes` can no longer be reverted: those parts no longer exist.
