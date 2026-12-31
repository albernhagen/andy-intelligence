---
title: The sandbox check gets its one Bash call from a scripted model, not a hosted one
status: proposed (AI-1429; accepted when its PR merges)
date: 2026-12-30
amends: 0071 (live sandbox check)
---

# 0703 — The sandbox check's Bash call comes from a scripted model

Before every build, update-from-main, fix and integrate task, the executor runs the sandbox check (ADR-0071). It runs the pinned `claude-code-action` once, under the agent's own sandbox settings, to make one Bash call with a fixed command, and the workflow judges what that call did. ADR-0071 had Haiku make the call and accepted the risk that "if it rewrites or refuses it, the run fails". On 2026-12-30 Haiku refused twice: the command reads `/proc/1/cmdline` and lists environment variable names, and it called that probing. That stopped MEDI-369's update from main and MEDI-426's build. AI-1427 reworded the prompt, which makes a refusal less likely but can't rule one out.

The check tests Claude Code's sandbox around its Bash tool. It never tested a model's judgement: the command is fixed, and the workflow, not the model, decides whether the check passed.

## Decision

- **A scripted model answers.** A new step starts `scripts/sandbox-lab/stub-model.mjs`, the sandbox test bed's stand-in for the Messages API (AI-63). It is given the check command, listens on `127.0.0.1:47615`, and serves at most 50 requests. Offered the Bash tool, it answers with one Bash call running that command. After the call has a result, it answers with a short text.
- **The check step points Claude Code at it.** It sets `ANTHROPIC_BASE_URL` (the action passes it through to Claude Code) and passes a placeholder `anthropic_api_key`. It gets no Claude credential and no `--max-budget-usd`.
- **The verify step stops it first.** Then it judges the execution log and the facts as before.
- **A start failure fails closed.** If the scripted model doesn't start, the check and verify steps are skipped, and the task's reason says "The sandbox check's scripted model did not start".
- **No paid helper call.** `HELPER_CALLS` drops the sandbox check, so a pay-per-use build's agent gets its whole reservation. The checks run of sync and fix stays a Haiku call.

## Consequences

- Good: no model can refuse or edit the check's command, so the check fails only when the sandbox does. The check costs nothing, and one fewer step holds a Claude credential.
- Good: the live check and the CI self-test (`sandbox-self-test`, `LAB_MODEL=stub`) now drive Claude Code the same way.
- Bad: the check no longer proves that a hosted model call works from inside the job; the agent step does that a minute later. A change to Claude Code's request shape could break the stub. The self-test runs the same stub against the pinned Claude Code on every executor change, so that shows up before merge.
- Only proven live: the action with a local `ANTHROPIC_BASE_URL`. Real Claude Code 2.1.358 made the one Bash call through the stub in a local run.
