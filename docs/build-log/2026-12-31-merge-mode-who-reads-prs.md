# 2026-12-31: Each project chooses whether PRs merge unread (AI-1466)

- Andy (Dec 30), on security finding R23: "agreed, but this should really be a configuration option on each project." The option is the merge mode; ADR-0735 makes every merge route and the weekly security review follow it.
- Checked in the code: the gate, the merge queue, `merge_pr`, session PRs, Dependabot's owner tickets and the App's own PRs read the mode again right before merging. Two skipped it: the Dependabot auto-merge workflow, which now only turns auto-merge off, and `scripts/coordinator/merge-queue.mjs`, which the runbook already forbade and is now deleted.
- R23 is closed; `R-AI-1466` replaces it, written by CI from the setting.
- Left as it was: `allow_auto_merge` in the repo settings, which nothing in the platform uses now.
