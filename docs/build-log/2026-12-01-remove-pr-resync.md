# 2026-12-01: Remove PR re-sync (AI-418)

**Decision (Andy, 2026-12-01):** remove Re-sync open PRs entirely; GitHub's own Update branch covers it (ADR-0169, superseding ADR-0111 and ADR-0139).

**What went:**

- The `resync-prs.yml` workflow, `platform/actions/resync-prs`, `scripts/resync-prs.mjs` and its `TOKEN_POLICY` entry.
- `POST /github/pr-sync`, the `prSync` project setting (Settings → Automation picker, MCP `set_pr_sync`).
- The `no-auto-sync` baseline label.

**What stayed:** the merge queue's own sync of the PR that is next (ADR-0150), the review verdict carry-forward over the App's base-branch merges (ADR-0140), and `scripts/coordinator/resync.mjs`.

**Optional cleanup (Andy):** delete the `RESYNC_PRS` repo variable and the `no-auto-sync` label; nothing reads them.
