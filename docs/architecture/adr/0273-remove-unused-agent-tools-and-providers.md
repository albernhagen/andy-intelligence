---
title: Remove unused agent tools and providers; keep their ports
status: proposed
date: 2026-12-10
supersedes: 0018 (Jules completion), 0185 (chat on the Claude subscription)
---

# 0273 — Remove unused agent tools and providers; keep their ports

AI-766, epic AI-764 (Simplify the product around steering). Every tier has routed to Claude Code on the Claude subscription, with the Claude API for chat, since routing shipped. Of 189 agent tasks in project AI (Nov 16 to Dec 10), none ran on anything else. Jules, OpenCode, OpenRouter, the Google subscription, the weekly model check and chat on the subscription (AI-461, never run live) were code, settings, docs and tests with no use: about 4,800 lines net, a Terraform job and a secret.

## Decision Outcome

| What        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent tools | Claude Code only. `HarnessKey` is `claude-code` or `direct`; `direct` is a chat turn's harness (one Claude API call, no tools), never a tier's route (`TIER_HARNESS`). Jules and OpenCode are gone.                                                                                                                                                                                                                                 |
| Providers   | `claude-sub` (the Claude subscription) and `claude-api` (the Claude API, paid per use, held by spend caps). The Google subscription (its daily task limit, the `daily_tasks` quota window, `RunStore.countCreatedSince`) and OpenRouter (its gateway adapter and the in-process direct executor) are gone.                                                                                                                          |
| Model check | The weekly `scout` step, its procedure and its scheduler job are gone. The weekly Claude model refresh (AI-477) it carried keeps running on its own job: `POST /jobs/model-refresh`, its own scheduler service account, the same OIDC check and hourly cap.                                                                                                                                                                         |
| Chat        | Claude API only. The Claude Code CLI leaves the control-plane image, the `claude-subscription-token` secret and the subscription's chat switch go, and Cloud Run memory returns to 512Mi.                                                                                                                                                                                                                                           |
| Stored data | Routing configs that name a removed option still load: removed providers, the `scout` step, `dailyTaskLimit` and `chat` are dropped on read; a tier route on another agent tool or provider is dropped, and a tier left empty falls back to its default Claude route. A save naming one is refused with the reason. Actor `scout` stays: the model refresh writes catalog changes as it, and old model-check proposals still parse. |
| Ports       | Kept: `Executor` and `ModelGateway` with their contract suites, so an agent tool or provider can be added back. Architecture goals 6 (model tiers) and 10 (contract-first) are "port kept, nothing built on it" beyond Claude.                                                                                                                                                                                                      |
| Milestones  | M9: Add Jules + model routing and M10: Paid models + spend caps move to Later; what they built (tiers, routing, quota fallback, the Claude API provider, spend caps) stays.                                                                                                                                                                                                                                                         |

### Consequences

- Good: one agent tool and two providers to reason about; the Models page loses an agent-tool picker, a chat switch and levels that meant nothing on the paid API; less image, Terraform and test surface.
- Bad: adding a second agent tool or a non-Claude model now means writing its adapter again against the kept port.
- Andy's step: apply `infra/control-plane` and deploy (runbook [`model-refresh.md`](../../runbooks/model-refresh.md)); until then the old scheduler job calls a route that no longer exists (404, nothing runs) and the alias refresh waits for the new job.
