---
title: Mechanical Ready gaps are repaired without reaching Andy
status: proposed
date: 2026-12-21
amends: 0312 (refine again twice per ticket, under its own cap), 0317 (Do all ignores the repair limits)
---

# 0382 — Mechanical Ready gaps are repaired without reaching Andy

AI-1045. Andy's rule (Dec 20): nothing mechanical reaches him, only real questions. On Dec 21 the inbox held 5 "not ready" tickets (AI-878..881, AI-883), each missing one criterion in EARS form, all saying "Autopilot reached its daily limit". Two causes: Autopilot's repair refine (ADR-0312) shared the 10-a-day cap with every other action, and refine changed a feature's criteria only when every proposed criterion was in EARS form, so one proposal that kept the old wording blocked the fix.

## Decision Outcome

| What               | Decision                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Refine's own fills | `earsFills`: with the same count, each non-EARS criterion takes its EARS proposal one for one; EARS criteria stay as written. `refineFills`: a size with no reason gets the proposed reason when refine judges the same size; the size never changes. `refine.md` asks for every criterion back in EARS form and a size reason every time. |
| Repair cap         | `refine_again` no longer counts against `AUTOPILOT_LIMITS.perDay`; it has its own `repairsPerDay` (40 a project per rolling 24 hours). Its daily-cap "Why you" reads that cap.                                                                                                                                                             |
| Tries per ticket   | `repairTries`: 2 repair refines per ticket, ever (was 1). After both, `refined_once` leaves it for Andy.                                                                                                                                                                                                                                   |
| Do all             | Andy's Do all on the not-ready group ignores the repair cap and the tries per ticket (his click, like the shared cap); held questions still stop it.                                                                                                                                                                                       |
| Inbox advice       | The `not_ready` next step says Autopilot repairs it on its own and Do all refines every one now.                                                                                                                                                                                                                                           |

### Consequences

- Good: a not-ready ticket whose only gaps are wording or a size reason is repaired right after its refine ends (the run-ended Autopilot pass), so it leaves Andy's inbox within minutes instead of waiting for tomorrow's cap.
- Bad: up to 40 extra refine runs a project a day, each a few cents on the subscription; every one still passes every per-ticket run, dial and spend cap.
- Risk: [R-AI-924](../../security/risks/R-AI-924.md) (updated).
