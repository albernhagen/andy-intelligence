# Baseline version and drift

Project settings → **Baseline** shows, for each of the project's repos, the baseline version its `.andy/baseline.json` records, the baseline commit it was compared with (andy-intelligence `main`), and every path that differs: **Missing**, **Differs**, **Lines** (missing `.gitignore` lines), **Seed** (a seed file not added) or **Record**. Each path says who fixes it: the App's update PR or the CLI (AI-496, ADR-0192).

- **Open update PR**: the App opens one PR on `baseline/update-<sha7>` that adds what is missing, overwrites managed files that differ (seeds are never changed) and records the new version. It never merges; the project's merge mode decides.
- **Workflows and agent settings** (`.github/workflows/**`, `.claude/**`): the page and the PR give the CLI command, `files <repo> --ref <sha>`.
- Drift is computed from the source's manifest, so a file added to the baseline shows up with no code change. Pin SHAs are ignored; a record of an older commit shows as "newer" baseline, not drift.
- Reads are cached 5 minutes per repo; **Check again** reads afresh (at most every 10 s). At most 5 repos per project are checked.

**How to use:** Project settings → Baseline; MCP `baseline_status` (read) and `open_baseline_update` (Andy only).
