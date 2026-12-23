---
title: "Gaps only Andy can answer get cost `facts`, and Autopilot never takes their recommendation"
status: proposed (accepted when merged)
date: 2026-12-23
amends: 0428 (Autopilot takes recommended answers within the Tolerance), 0075 (gap cost)
---

# 0528 — Gaps only Andy can answer get cost `facts`, and Autopilot never takes their recommendation

AI-1199. Amends ADR-0428 (Autopilot takes recommended answers within the Tolerance) and adds a value to ADR-0075's gap cost.

## Context

On AI-704 refine asked for numbers from a Dashboards card, data the build agent can't read. It rated the gap `direction` and recommended "Paste the card's rows ... into the ticket". Autopilot took that recommendation three seconds later, so the question closed with no data. The answer then left the ticket flagged `questions` with no open question: nothing in the web UI let Andy settle the held question that remained.

## Decision Outcome

- `GapCost` gains `facts`: no guess will do because only Andy has the answer (production data, an account, something he saw). Refine (`refine.md`, its schema, the refine chat) rates such gaps `facts`; a `facts` gap is always asked, never assumed.
- Autopilot leaves a question for Andy, with the new reason `facts_needed`, when its cost is `facts` or when its recommended answer starts as a task for him (paste, share, provide, supply, upload, attach, look up, read off, fill in, "tell me/us"). The wording check catches a mis-rating; a false match only leaves the question with Andy.
- Answering the last open question while held questions are all the Ready checklist misses flags the ticket `not_ready` with that note, as refine does (ADR-0189, AI-1000), so the box lists the held questions with Accept the recommendation.

## Consequences

- Fewer questions settled automatically; only those whose answer Andy alone has.
- Flags already stale (cause `questions` with no open question) are not repaired by this change.
