# 2026-12-08: Needs-you actions audit (AI-656)

Andy, on MEDI-12: the only call to action was "Start build task again", which fails every time. Goal: run all work from the web UI. Audit of every Needs-you cause (ADR-0189) and its primary action before and after AI-656.

| Cause                                                      | Action now                                                                            | Restart            | Settles it?                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------- |
| questions, plan_review                                     | their cards                                                                           | none               | yes                                               |
| not_ready                                                  | Refine with Claude (was: Run refine again, after refine said it had nothing to ask)   | repeats            | yes (fixed)                                       |
| refine_cap                                                 | Refine with Claude (was: Run refine again, always refused `run_limit`)                | repeats            | yes (fixed)                                       |
| build_cap                                                  | Start build again (was refused `run_limit`; Andy's start now skips the cap, ADR-0191) | may_repeat         | yes (fixed)                                       |
| plan_rejected                                              | Start plan task again (refused past the plan cap; fixed the same way)                 | helps              | yes                                               |
| verifying_stuck, verifying_moved_by_hand, verify_cap, todo | Move to Done                                                                          | none               | yes                                               |
| verify_failed                                              | Start a fix build (gets the failed criteria)                                          | helps              | yes                                               |
| deploy_failed                                              | Start a fix build; not told why the deploy failed                                     | may_repeat         | partly: AI-659                                    |
| start_failed                                               | Open model settings; fits routing errors only                                         | repeats            | partly: AI-660                                    |
| fix_cap, sync_cap                                          | Open PR; "fix by hand"                                                                | none               | no from the web: AI-658                           |
| epic_sync                                                  | Fix-up runbook (gcloud, terminal)                                                     | none               | no from the web: AI-657                           |
| merge_hold, merge_failed, night_report                     | Open PR (merge on GitHub)                                                             | none               | yes                                               |
| pr_closed, night_skipped, main_red_fix                     | Start a build                                                                         | may_repeat / helps | yes                                               |
| task_failed (failed agent task)                            | Start task again; repeats when the failure is deterministic (MEDI-12)                 | may_repeat         | partly: AI-652 to AI-654                          |
| platform_failed                                            | Open the task log                                                                     | repeats            | no restart offered; AI-654 files the platform fix |
| task_lost                                                  | Start task again once the runner is back                                              | helps              | yes                                               |

Guard: `CAUSE_RULES` (one entry per cause, compile-checked) and `needs-you-reason.test.ts`.
