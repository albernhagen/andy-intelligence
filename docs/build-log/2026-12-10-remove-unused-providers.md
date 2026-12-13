# 2026-12-10: Unused agent tools and providers removed (AI-766)

**Cause:** the Dec 10 simplification review (epic AI-764: Simplify the product around steering) found every tier routing to Claude Code on the Claude subscription since routing shipped; Jules, OpenCode, OpenRouter, the Google subscription and chat on the subscription (AI-461) never ran; the weekly model check ran but its proposals were never needed. Andy approved removing them.

**Change (ADR-0273):**

- Routing offers Claude Code on the Claude subscription or the Claude API; `direct` is a chat turn's harness only. The Models page loses the agent-tool picker, the subscription chat switch and the Claude API's levels.
- Stored routing configs naming a removed option still load: dropped on read, an emptied tier falls back to its default. Saves naming one are refused.
- Stored tickets naming a removed tool or provider in `assignee` or `modelPin` read it as unset (store schema v4, `ticketV3toV4`). Old model check runs keep step `scout` for history; routing uses `RoutedStep`, which leaves it out.
- The weekly Claude model refresh moves to its own job, `/jobs/model-refresh`; the model check, its job and the subscription token secret go. Cloud Run memory back to 512Mi.
- Kept: the `Executor` and `ModelGateway` ports and contract suites. M9: Add Jules + model routing and M10: Paid models + spend caps move to Later.

**Andy:** apply `infra/control-plane` and deploy (runbook `model-refresh.md`).
