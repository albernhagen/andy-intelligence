---
title: A task that couldn't start stores what refused it, and Autopilot starts it once that clears
status: proposed
date: 2026-12-20
amends: 0312 (the retry rule reads the stored refusal, not the note), 0189 (a field on the system reason)
---

# 0355 — A task that couldn't start stores what refused it, and Autopilot starts it once that clears

AI-868. Every `start_failed` flag offered "Open model settings", which fits only a routing failure (AI-660). A start refused at a cap, with the project's builds off, or by GitHub got the wrong button, and Autopilot (ADR-0312) told a dispatch refusal from the rest by matching text in the note.

## Decision Outcome

| What               | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data model         | `SystemNeedsYouReason.start` (optional, additive): `{ refusedBy, step }`, `refusedBy` one of `routing`, `model_pin`, `cap`, `builds_off`, `dispatch` (`StartRefusal` in contracts). Written with every `start_failed` flag whose refusal is one of the five; a refusal that is none of them (no repo, ticket changed) is stored without it. A flag stored before it reads its note as before: a dispatch refusal, else routing.                                                           |
| Telling them apart | From the error, never its text: `NoRoute` (with `modelPin` when the ticket's pin is among the unusable routes) and `BuildsOff` subclass `DomainError` with the old codes; `dispatch_failed` is dispatch; `run_limit`, `spend_cap`, `quota_reserve`, `reservation_limit`, `rate_limited` are a cap (`startRefusalOf`, `packages/domain/src/start-refusal.ts`).                                                                                                                             |
| Action             | Per refusal (`START_REFUSAL_RULES`): routing opens the model settings; model pin opens the ticket's fields; builds off opens Automation settings ("Turn on builds"); cap and dispatch start the task again (Andy's own start isn't capped per ticket and queues at a full slot). The `needs-you-reason` guard test checks each: no start where a restart repeats. `CAUSE_RULES.start_failed` stays the fallback.                                                                          |
| Autopilot          | Cap and dispatch: started again once an hour has passed since the flag (cap asks `waits_for_cap`, dispatch `waits_for_reset`). Routing, model pin and builds off: started once their cause has cleared (`RunService.startCleared`: a route of the ticket's tier resolves, builds are on); until then `fix_route` or `builds_off`. Once per ticket per 24 hours, logged with Undo, as before. A cap refusing the retry counts like a dispatch refusal and the flag stores the new refusal. |
| When it runs       | Every Autopilot pass, plus one after a project settings save (`ProjectService.update`) and a project model settings save (`RoutingSettings.onProjectSaved`). A global model settings save waits for the project's next pass.                                                                                                                                                                                                                                                              |

### Consequences

- Good: each flag's button settles its cause; a fixed setting starts the task without a second click.
- Bad: a check of the route per flagged ticket and pass (one routing read, at most `ROUTINE_SCAN_MAX` tickets).
- Risk: [R-AI-868](../../security/risks/R-AI-868.md).
