---
title: The ideas review recommends Up next, keep or drop and never moves an idea
status: "superseded by 0774 (ideas review removed, AI-1540); was proposed"
date: 2026-12-27
---

# 0618 — The ideas review recommends and never moves an idea

Andy (Dec 27): on Autopilot he wants every idea reviewed against what the project is doing now, with a recommendation to move it to Up next, keep it, or drop it. Board → Ideas (AI-1081) already gives him the three moves; it lacked a judgement per idea.

## Decision

- **One capped direct model turn** on the project's `chat` route (`IdeaReviewService`, `packages/domain/src/idea-review.ts`), like New work drafting (ADR-0234). It reads the milestones, Up next, Working, recently Done and up to 150 ideas, and hands back one recommendation per idea with a reason, plus a summary.
- **New store, one record per project:** `IdeaReviewStore` (`config/idea-review-{projectId}`), replaced by each review. A failed turn is stored only when no good review exists.
- **Recommend only.** Nothing moves or cancels a ticket on its own, not even on Autopilot: Up next spends (refine starts) and Andy has said he picks Up next himself (Dec 21). He accepts on Board → Ideas, per row or with Accept recommendations, through the existing moves and their Undo.
- **Autopilot runs it** from the hourly stall check, which only queues one `idea_review` check per due project (so it never waits on a turn): projects with Autopilot on, at most once per 24 hours each counting failed tries (`attemptedAt`), only when the set of ideas changed, at most 2 projects per pass. Anyone with owner rights can review now (web Review ideas, MCP `review_ideas` with `refresh`).
- One in, one out: adds a store, a model step and an MCP tool; nothing can go, since the Ideas page stays where recommendations land.

## Consequences

- Up to about $1.50 a day per Autopilot project with changing ideas, under the spend caps.
- Ideas past 150 are left out (oldest first) and the page says how many.
- Undo: turn the feature off by removing the stall check's call; the stored records are harmless.
