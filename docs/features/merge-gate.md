# Merge gate

Per PR or check webhook, judges agent PRs on GitHub facts, not PR text. Vetoes: no verification output, protected or tooling paths, spike code outside `docs/`, a failing required or review check. Then `mergeVerdict` under the project's saved merge mode (ADR-0124): up to date with `main`, no accepted label, no open finding on the head, no kept path, no high-risk path in `low-risk`; unknown means wait; no mode saved, nothing merges (ADR-0134). Records mode and verdict per task; squash-merges once per head; failed merges flag the ticket; close records outcome, metrics

**How it works:** the API runs the gate on each GitHub PR or check webhook for an agent PR. It reads the PR's facts from GitHub, applies the vetoes and `mergeVerdict`, records the verdict on the task and squash-merges through the repo's merge queue.

**How to use:** Project settings → Merge mode, or MCP `set_setting` `mergeMode` (tighten only)

**Touches check (AI-854):** beside the gate, not in it, each push to an agent PR compares its changed files with the build's `touches`. Files outside them get a system comment on the ticket listing up to 20 of them, and the task records `touchesCheck` and `touchesOutside` (up to 50 paths). A PR within its touches shows nothing. If the files can't be read in full, the ticket says `touches check unavailable`. It never holds a merge: the PR keeps its queue place and the rebase step catches a conflict. Touches that aren't paths ("PR checks") or are empty give no warning. A comment is added only when the result changes.
