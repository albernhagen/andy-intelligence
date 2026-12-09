# Baseline version and drift

Project settings → **Baseline** shows, for each of the project's repos, the baseline version its `.andy/baseline.json` records, the baseline commit it was compared with (andy-intelligence `main`), and every path that differs: **Missing**, **Differs**, **Lines** (missing `.gitignore` lines), **Seed** (a seed file not added) or **Record**. The App's update PR fixes every path (AI-496, ADR-0192, ADR-0202).

- **Open update PR**: the App opens one PR on `baseline/update-<sha7>` that adds what is missing, overwrites managed files that differ (seeds are never changed) and records the new version. It never merges; the project's merge mode decides.
- **Open PR link** (AI-695): when a `baseline/*` PR is already open in a repo, the section links it ("Review and merge PR #N") in place of the button; MCP `baseline_status` gives it as `openPr` and the page's path as `href`.
- **Automatic (ADR-0202):** each merge into andy-intelligence `main` opens the update PR in every registered repo that differs and has no `baseline/*` PR open that holds it (5 repos read a merge, 20 s). Just merge it. An older update PR with only the App's commit is replaced: the new one opens and the old one is closed with "Superseded by #N" (AI-633, ADR-0231); the registration PR, or an update PR someone pushed to, still holds the repo.
- **Workflows and agent settings** (top-level `.github/workflows/*.yml`, `.claude/settings.json`) are in the update PR too. Both are kept paths, so Andy merges.
- Drift is computed from the source's manifest, so a file added to the baseline shows up with no code change. Pin SHAs are ignored; a record of an older commit shows as "newer" baseline, not drift.
- Reads are cached 5 minutes per repo; **Check again** reads afresh (at most every 10 s). At most 5 repos per project are checked.
- **The project's baseline config (AI-585, ADR-0217):** a path set **Off** or **Kept local** is never written by the update PR and never drift; it's listed under the repo with its reason. A kept file whose baseline version changed since it was kept shows **Baseline moved since you kept yours** with a link to the source diff. The update PR writes the overrides (state and reason per path and rule) into `.andy/baseline.json` `overrides`; a record that no longer matches is **Record** drift. A paused project gets no automatic update PR until the pause date (the button still works). Off workflows' required checks and off ruleset rules are left out of the App's settings rollout; kept-local rules stay as the repo has them. Reasons are committed to the repo, so a public repo shows them. The CLI's `check` and `apply` don't read the config yet (AI-603).

## Platform catch-ups (AI-522, ADR-0204)

Changes the update PR can't copy (a config tweak, a code change, a convention) are entries in `platform/baseline/catch-up.json`. The Baseline page lists each with its status for the project: **Ticketed** (its ticket linked), **Pending** (auto catch-up off, or the daily cap), **Done** (a `doneIf` check holds), **Not needed** (no `appliesIf` match), **Unknown** (repos unreadable) or **Skipped** (the project's baseline config skips it, with the reason: AI-587).

- With **Auto catch-up with the platform** on (Settings → Automation, default), each due entry opens one ticket in Up next, "Catch up: <title>", once per project, at most 3 a day. Checked after every merge to the source's main, after the project's own main moves, and on each page read.
- **Start catch-up** opens one by hand while none is open.
- **Skipped:** skip a catch-up in Project settings → Baseline configuration (or MCP `set_catch_up_skip`) with a reason, and no ticket opens for it, automatic or by hand. A ticket already open stays. Stop skipping it and it is due again.
- Adding a catch-up: add an entry (permanent `id`, `title`, `source` ticket, `body`, `acceptanceCriteria`, `appliesIf`, `doneIf`), and name its id in the PR's `Catch-up:` line (`none`, or no line, when there isn't one; CI fails only an unknown id).

**How to use:** Project settings → Baseline (`/p/<project>/settings#baseline`; `/p/<project>/settings/<section>` redirects to the hash); MCP `baseline_status` (read; may open due catch-ups), `open_baseline_update` and `start_catch_up` (Andy only), `set_auto_catch_up`.
