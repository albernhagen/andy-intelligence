---
title: A failed Improve platform ticket gives its daily slot back when no ticket landed
status: proposed (accepted when Andy merges AI-1213's PR)
date: 2026-12-24
amends: 0214 (a slot is spent even if filing fails; now only for config proposals)
---

# 0563 — A failed Improve platform ticket gives its daily slot back when no ticket landed

AI-1213 caps automatic platform-feedback tickets at 3 per managed project per UTC day (ADR-0214's cap). AI-1218 made a managed project's Improve run file such tickets too, sharing the cap.

## Context and Problem Statement

ADR-0214 keeps a slot spent when the ticket create fails, so a create that landed but reported an error can't be retried past the cap. For a config proposal that is cheap: the proposal waits for Andy's Accept. An Improve fix is retried by the weekly pass every 6 hours, so a create that keeps failing would spend all 3 slots each day and block the project's other platform feedback for the day.

## Decision Outcome

For an Improve platform ticket only: when the create fails, the platform reads project AI's open tickets again.

- A ticket with the same title is open: the create landed. The fix links it and the slot stays spent.
- No such ticket: nothing was filed. The slot is given back (`ConfigChangeStore.releasePlatformFeedbackSlot`).
- The read fails, or giving the slot back fails: the slot stays spent (fail closed).

Config proposals keep ADR-0214's rule.

### Consequences

- Good: a create that keeps failing doesn't use up the day's slots.
- Bad: a create that landed and whose ticket was closed or retitled between the create and the re-read (milliseconds) is missed, so one extra ticket can be filed that day. Bounded: it needs the create to fail after landing and a change to that ticket in that window.
- One in, one out: the release method is a new write on the existing slot record, not a new store; nothing it replaces.
