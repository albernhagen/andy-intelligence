# 2026-11-30 — AI-417: Simplify PR checks

Andy, 2026-11-30: PR checks failed too often for reasons that weren't real problems. His words in the project thread, answering a proposal to widen floors from about 2 to about 5 points and to stop the release-note check failing over the screenshot table: "Coverage floor widening is fine"; "release note feels like it should just be made better so that it doesn't fail".

| Change                                                                                                                                                        | Why                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| The release-note check reads only the release-note block                                                                                                      | It failed PRs over the before-and-after screenshot table, which only a Mac run could write |
| The table rule moved to the `ui-screenshots` check: the table goes to the job summary from the diff; a missing or stale table in the description is a warning | One check owns screenshots; ADR-0153's status line notes it                                |
| Coverage floors: measured minus about 5 points (was about 2)                                                                                                  | Small unrelated changes tripped the floors                                                 |
| `AGENTS.md`: a changed screen always gets its screenshots and table refreshed in the same PR                                                                  | Agents do this every time, so the warning stays rare                                       |

Not in this PR: removing "Re-sync open PRs" (its own ticket; GitHub's branch update covers it), and splitting screenshot specs from behaviour specs in `apps/web/e2e/`.
