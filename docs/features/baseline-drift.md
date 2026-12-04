# Baseline version and drift

Project settings → **Baseline** shows, for each of the project's repos, the baseline version its `.andy/baseline.json` records, the baseline commit it was compared with (andy-intelligence `main`), and every path that differs: **Missing**, **Differs**, **Lines** (missing `.gitignore` lines), **Seed** (a seed file not added) or **Record**. The App's update PR fixes every path (AI-496, ADR-0192, ADR-0202).

- **Open update PR**: the App opens one PR on `baseline/update-<sha7>` that adds what is missing, overwrites managed files that differ (seeds are never changed) and records the new version. It never merges; the project's merge mode decides.
- **Automatic (ADR-0202):** each merge into andy-intelligence `main` has the App open the update PR in every registered repo that differs and has no update PR open: at most 5 repos read a merge, round robin, one at a time, 20 s. One open baseline PR per repo (the registration PR counts); once it's merged or closed, the next merge opens a fresh one. Nothing to do but merge it.
- **Workflows and agent settings** (top-level `.github/workflows/*.yml`, `.claude/settings.json`) are in the update PR too. Workflow changes are a kept path, so Andy merges. The CLI (`files <repo> --ref <sha>`) still works.
- Drift is computed from the source's manifest, so a file added to the baseline shows up with no code change. Pin SHAs are ignored; a record of an older commit shows as "newer" baseline, not drift.
- Reads are cached 5 minutes per repo; **Check again** reads afresh (at most every 10 s). At most 5 repos per project are checked.

**How to use:** Project settings → Baseline; MCP `baseline_status` (read) and `open_baseline_update` (Andy only).
