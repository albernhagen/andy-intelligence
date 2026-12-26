---
title: Task eval runs read agent rules from the PR or branch head, not model routing
status: proposed (accepted when Andy merges AI-1135's PR)
date: 2026-12-26
amends: 0401 (which PR changes start a run), 0470 (AGENTS.md left out), 0482 (the trigger list)
---

# 0595 — Task eval runs read agent rules from the PR or branch head, not model routing

AI-1135. A platform PR's eval run read only the replayed step's procedure and result schema from the PR head. A PR changing `AGENTS.md` got "not an agent tool change", so a change every agent reads was never measured before it merged (ADR-0470 left it out for that reason). The ticket also asked for the routing defaults. Those (`DEFAULT_ROUTING` in `packages/contracts`) are used only while no global routing is saved; one has been saved since Dec 3, so a PR changing them changes no task's route.

## Decision Outcome

| What    | Decision                                                                                                                                                                                                                                                                                                          |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger | A changed `AGENTS.md` (root or any folder) starts a PR run, and every case reads it, so the run takes them all.                                                                                                                                                                                                   |
| Overlay | For an eval task with `procedureSha` on the platform repo, the executor lists every `AGENTS.md` at that commit (git trees API, job token), writes each over the case's checkout, removes one the commit deleted, and records the paths; the collected change resets them, so graders grade only the agent's work. |
| Fail    | A listing that fails or is cut short, a refused path, or a failed read fails the task, as a failed procedure read does.                                                                                                                                                                                           |
| Routing | Not read from the head. Route and effort changes are saved settings, measured with a comparison run (AI-1193).                                                                                                                                                                                                    |

### Consequences

- Good: an `AGENTS.md` change gets a measured `task-evals` verdict before it merges.
- Bad: every `AGENTS.md` PR costs a full run (up to 9 cases) of subscription quota, inside the same caps (3 runs per PR a day, 80% reserve).
- Bad: a managed project's case (none today) runs too, though it reads its own repo's rules, unchanged.
