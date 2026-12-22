---
title: A managed project names jobs from its ci-project.yml as extra required checks, kept in the control plane's baseline config
status: proposed (accepted when merged)
date: 2026-12-22
amends: 0217 (the baseline config gains `requiredChecks`, which adds checks to the project's main ruleset)
---

# 0438 — Project required checks

AI-795: AI-772 (ADR-0283) moved project CI jobs into `.github/workflows/ci-project.yml`, but nothing made them gate merges. The `protect-main` ruleset comes from `platform/baseline/github/ruleset-main.json` and settings are compared exactly, so a check added by hand on the repo was drift and the next apply removed it. Seen on a managed Go project: Go CI failures no longer blocked merges.

## Considered Options

1. **A list in the control plane's baseline config** (ADR-0217), set by Andy on the web or MCP, mirrored into `.andy/baseline.json`. Andy accepted this (ticket question, 2026-12-22).
2. **A list in the repo's `.andy/baseline.json`.** No UI work, but any merged PR, an agent's included, could add or drop a merge gate.
3. **Every job in `ci-project.yml` is required.** No setting, but no advisory jobs, and a renamed job blocks merges until the ruleset catches up.

## Decision Outcome

Option 1.

- `BaselineConfig.requiredChecks` (default empty, at most 20, names of letters, digits, spaces and `._-()/:`). The setter refuses an empty, malformed or repeated name and any name `ruleset-main.json` already requires: a project adds checks, never drops or renames a platform one. The security floor is unchanged.
- `resolveBaseline` returns them as `addedChecks`; `withProjectBaseline` appends them to `protect-main`'s required checks with the platform checks' integration (GitHub Actions). With none, the ruleset is exactly what it was. Apply settings, the apply after an update merge and the release rollout all go through it.
- The update PR mirrors them as `.andy/baseline.json` `overrides.requiredChecks`. The control plane never reads them back. The CLI's guard (AI-603) counts them: its `apply` skips rulesets on such a repo instead of removing them; its `check`, when the record lists only these checks, compares the rulesets with them required (they only add gates and `check` writes nothing), so the weekly review still checks the security floor. The system review reports a mirror whose list differs from the control plane's.
- Saving changes the config only; the repo's ruleset follows at Apply settings, the next update merge or the next release rollout.
- A listed name no job in the repo's `ci-project.yml` reports (a job's `name:` when it has one, else its ID, as GitHub names the check) is shown as `missingChecks` on the drift read (web and `baseline_status`), and apply still requires it. Andy's held question chose this (assumed, reversible): a visible block beats a gate that silently disappears.

## Consequences

- A project's own CI can gate its merges without a kept-local ruleset rule, and updates keep it.
- A wrong name blocks every PR on that repo until it is fixed or removed; the Platform files page names it.
- One more ConfigChange key, `checks:required`, revertable like the others.
