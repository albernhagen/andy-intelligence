---
title: The ideas review is removed
status: proposed (AI-1540; accepted when its PR merges)
date: 2027-01-01
---

# 0774 — The ideas review is removed

AI-1540. Supersedes 0618.

## Cause

The platform is being made smaller (AI-1510, set A, picked by Andy). Board → Ideas showed a model's suggestion per idea: move it to Up next, keep it or drop it. Andy would decide each idea without it.

## Decision

- Remove the review: the panel and the per-row suggestion on Board → Ideas, the two `/api/projects/{id}/ideas/review` routes, the MCP tool `review_ideas`, Autopilot's daily review with its queued check `idea_review`, and `IdeaReviewStore`.
- The Ideas page stays, with Up next, Keep, Drop, their keys and Undo.
- Stored records (`config/idea-review-{projectId}`) stay where they are. Nothing reads them, so no migration runs.

## Consequences

- One less model call that Autopilot starts by itself, in every project, MEDI included.
- Andy loses the suggestion and its reason per idea.
- A review queued just before the deploy is delivered to a route that no longer exists. It spends nothing, and the queue gives up after its 3 tries.
- A revert brings the feature back, with the last stored reviews.
