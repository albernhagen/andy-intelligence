# 2026-12-06: A fix for a red main merges through the hold (AI-596)

- **What:** while `main` is red, `mergeVerdict` waives `main_red` for a PR whose head contains `main`'s tip and passes every red check (ADR-0219). Threads merge their own fix through `merge_pr`; the queue judges past held entries to reach it.
- **Why:** Dec 6, two overnight flaky reds each held the queue for hours until Andy hand-merged the fix (ADR-0154 held the fix too).
- **Found:** with the head required to contain the red tip, any PR passing the red check is a fix by construction (its tree is what lands), so no PR text or label is needed. A flaky red now holds only PRs behind `main`.
