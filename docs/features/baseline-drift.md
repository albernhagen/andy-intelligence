# Baseline version and drift

Project settings → **Baseline** shows, for each of the project's repos, the baseline version its `.andy/baseline.json` records, the baseline commit it was compared with (andy-intelligence `main`), and every path that differs: **Missing**, **Differs**, **Lines** (missing `.gitignore` lines), **Seed** (a seed file not added) or **Record**. Each path says who fixes it: the App's update PR or the CLI (AI-496, ADR-0192).

- **Open update PR**: the App opens one PR on `baseline/update-<sha7>` that adds what is missing, overwrites managed files that differ (seeds are never changed) and records the new version. It never merges; the project's merge mode decides.
- **Workflows and agent settings** (`.github/workflows/**`, `.claude/**`): the page and the PR give the CLI command, `files <repo> --ref <sha>`.
- Drift is computed from the source's manifest, so a file added to the baseline shows up with no code change. Pin SHAs are ignored; a record of an older commit shows as "newer" baseline, not drift.
- Reads are cached 5 minutes per repo; **Check again** reads afresh (at most every 10 s). At most 5 repos per project are checked.

## Platform catch-ups (AI-522, ADR-0204)

Changes the update PR can't copy (a config tweak, a code change, a convention) are entries in `platform/baseline/catch-up.json`. The Baseline page lists each with its status for the project: **Ticketed** (its ticket linked), **Pending** (auto catch-up off, or the daily cap), **Done** (a `doneIf` check holds), **Not needed** (no `appliesIf` match) or **Unknown** (repos unreadable).

- With **Auto catch-up with the platform** on (Settings → Automation, default), each due entry opens one ticket in Up next, "Catch up: <title>", once per project, at most 3 a day. Checked after every merge to the source's main, after the project's own main moves, and on each page read.
- **Start catch-up** opens one by hand while none is open.
- Adding a catch-up: add an entry (permanent `id`, `title`, `source` ticket, `body`, `acceptanceCriteria`, `appliesIf`, `doneIf`), and name its id in the PR's `Catch-up:` line (`none`, or no line, when there isn't one; CI fails only an unknown id).

**How to use:** Project settings → Baseline; MCP `baseline_status` (read; may open due catch-ups), `open_baseline_update` and `start_catch_up` (Andy only), `set_auto_catch_up`.
