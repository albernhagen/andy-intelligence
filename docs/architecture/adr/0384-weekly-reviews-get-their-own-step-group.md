---
title: The weekly reviews get their own step group, on frontier by default, and the system security review follows it
status: proposed (accepted when Andy merges AI-1046's PR), amended by 0692 (the answer is a full model id), 0772 (`summary-chat` retired)
date: 2026-12-21
amends: 0289 (step groups), 0221 (weekly review tasks), 0197 (system review caller rule)
---

# 0384 — The weekly reviews get their own step group

AI-1046.

## Context and Problem Statement

ADR-0289 put the weekly architecture, design and product reviews and the weekly summary in the Reviewing group with PR reviews and post-deploy checks. Those run on every PR and deploy, so they want a cheaper tier; the weekly reviews run once a week and look across the whole system, so Andy wants them on the best model. In practice the weekly review tasks ignored routing altogether (hard-wired to strong), and the system security review workflow ran on the action's default model.

## Decision Outcome

1. **A fifth group, `weekly-reviews`** ("Weekly reviews" on Models): `architecture-review`, `design-review`, `product-review`, `summary-chat` (and history-only `milestone-review`). Default tier frontier (Fable). Reviewing keeps PR review, post-deploy checks, the integrator and the daily digest summary, on strong.
2. **Every project gets frontier without a save.** A stored config with no `weekly-reviews` reads it at its default; a config stored per step before ADR-0289 also reads it at its default, while its other groups upgrade as before. A project changes it on Models (web) or MCP `set_setting` `groupTier`.
3. **Weekly review tasks resolve their route.** `requestWeeklyReview` takes the project's routing (`resolveRoute`), with `by_size` read as strong (no ticket), and refuses when no route can run.
4. **The system security review asks for its model.** Its `changes` job (no agent) calls the read-only `GET /github/system-review-model` with an Actions OIDC token whose audience is the service URL plus that path, under the system review caller rule (ADR-0197). The answer is the first usable `claude-code` / `claude-sub` route of the group's tier (the workflow runs on the repo's subscription token); the job checks it as a model alias and passes it as `--model`. No answer, a refusal or a bad value falls back to `fable`, the group's default, with a warning. Managed repos get it through the reusable workflow they already call `@main`.

### Consequences

- Fable is twice Opus's API price ($8/$40 vs $4/$20 per million tokens in/out). The weekly agent reviews and the security review run on the subscription (quota, not dollars); the weekly summary is one Claude API turn a week per project, held by the spend caps.
- A project whose frontier tier has no subscription route gets the fallback Fable in the security review; its agent reviews follow its own routes.
- Risk: [R-AI-1046](../../security/risks/R-AI-1046.md).
