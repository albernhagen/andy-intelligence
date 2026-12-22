---
title: "`task-evals` is the required merge gate for agent tool changes; a skip blocks only agent PRs"
status: proposed (accepted when Andy merges AI-945's PR); amended by 0480 (reports without holding PRs for now)
date: 2026-12-22
amends: 0427 (skip and wait states), 0040 (the agent-evals workflow check is retired)
---

# 0470 — `task-evals` is the required merge gate for agent tool changes; a skip blocks only agent PRs

AI-945, step 5 of epic AI-938 (the platform improves itself). The Improve agent may only merge a procedure change on its own once the change is measured. The `task-evals` check (ADR-0427) carries the AI-701 verdict, but `main` didn't require it from the ruleset file, a skipped run failed every PR, a waiting PR had no check, and a second gate, the `agent-evals` workflow, spent quota on other cases with other thresholds.

## Decision Outcome

Andy's answers on the ticket's questions (Dec 22): replace `agent-evals`; skip passes for people, blocks agent PRs; platform repo only.

| What       | Decision                                                                                                                                                                                                                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Required   | `platform/baseline/github/ruleset-main.json` requires `task-evals` with `integration_id` = the control plane App (`release_tag_app_id`), so a workflow job of that name can't satisfy it. It is source-only (`source-only.json`): managed repos don't get it. The CLI's `apply` sets it; no hand step.                                                      |
| One gate   | `.github/workflows/agent-evals.yml` and its required check are removed. Its runner and review-agent cases stay for the `sandbox-self-test` plumbing steps and local runs.                                                                                                                                                                                   |
| Waiting    | A harness PR that waits on another run gets an in-progress check ("Waiting for another eval run"): pending, which blocks a merge. Every way out of waiting that starts no run for it (the reserve, a failed start, no room on the next run) completes it as a skip, so it never stays pending.                                                              |
| Skipped    | No run, or a run cut short, because of the 80% quota reserve, the PR's 3 runs in 24 hours, or a full waiting list: **neutral** (passes) on a person's PR, **failure** on an agent's. A PR waiting on a run that stops at the reserve gets the same skip check.                                                                                              |
| Agent's PR | Its head branch starts with `agent/` (the executor's builds), `claude/` (Claude sessions, which can merge under all-clean without Andy) or a ticket key and `/` (the agent rules' fallback branch). PR authors can't tell agents from Andy (sessions push as Andy). When the PR can't be read at the run's end, it counts as an agent's: a skip then fails. |
| Unchanged  | Verdict thresholds (AI-701, ADR-0282); no main baseline still fails; harness paths (`HARNESS_PATHS`). `AGENTS.md` and routing defaults aren't added: a run reads only the step procedure and schema from the PR head, so it would spend quota measuring main's versions.                                                                                    |

### Consequences

- Good: an agent PR that changes the harness can't merge unmeasured; a person's PR never stalls on quota.
- Good: one eval gate, one set of thresholds, one quota spend per harness PR.
- Bad: review-agent procedures (adversarial and security review) are no longer measured on PRs: task eval cases replay build, refine and fix only.
- Bad: a person's harness PR at the reserve merges unmeasured; the check says so.
- Risk: the person/agent split trusts the branch name. Agents push `agent/`, `claude/` and `<KEY>/` branches by their rules; an agent told to use another name, or a person choosing one, gets a person's skip. Residual, documented in R-AI-945.
