---
title: Agents are started with the model catalog's full model id, never a family name
status: proposed (AI-1420; accepted when its PR merges)
date: 2026-12-30
amends: 0190 (model catalog), 0384 (system review model), 0642 (same-family versions adopted)
---

# 0692 — Agents are started with the catalog's full model id

ADR-0642 said Opus 5.6 and Sonnet 5.6 were already running everywhere, because every route uses a family name (`opus`) and the catalog had moved. That was true only of chat. Agent tasks passed the family name to Claude Code, and the pinned Claude Code (2.1.332) resolves `opus` to `claude-opus-5-5`: an agent task log of 2026-12-30 shows it. The newest claude-code-action (Claude Code 2.1.345) doesn't know 5.6 either, so raising the pin doesn't fix it and would always lag.

## Decision

- **The control plane resolves the name.** A task's context carries the catalog's full id (`modelIdFor`) for the agent, the eval judge and the scorers. The system security review's model answer does too. A route naming a full id is unchanged.
- **PR reviews read a public address.** `GET /models/current` answers each family's current id. `agent-review-prepare` reads it (`scripts/review-model.mjs`) and passes the id to `--model`. It is public with no credential, the first such route besides `/health` and `/config.json`: the alternative, an Actions identity token, would need `id-token: write` in a job that runs next to PR code. It says only which public model names are in use.
- **Fallback.** If that read fails, the review runs on the family name with a warning. An older version is better than no review.
- **The task records what ran.** `Run.modelVersion` holds the id the task was sent, then the one Claude Code's log names. The task page, ticket, PR summary card and MCP show it.

## Consequences

- Good: a new version reaches agent tasks in every project as soon as the weekly refresh moves the catalog, and PR reviews with it, with no edit.
- Bad: until the pinned Claude Code knows a version, it treats the id as an unknown model: it logs a warning and caps one reply at 32,000 output tokens instead of 128,000. Thinking, effort and tools are unchanged. The monthly action update removes this.
