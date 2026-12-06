# 2026-12-06: Rulesets follow baseline update merges (AI-577)

**Why:** AI-555 cut required checks, but the settings rollout (AI-429) ran only on a new CLI tag, and at release time, before a managed repo had the workflows that report the new checks. Each managed repo needed a manual `apply` after its update PR merged.

**What:** a merged `baseline/update-<sha7>` PR in a managed repo now applies the settings at the version its `.andy/baseline.json` records (must be on the source's `main`). For andy-intelligence itself Andy chose (decision card, Dec 6) to keep applying by hand: a merged ruleset change opens a Needs-you ticket with the commands.

**Left:** a settings-only source change (no managed file differs) opens no update PR, so it reaches managed repos with the next CLI release or the next update PR.

**Per-project config (AI-586, ADR-0217):** the update-merge apply, like the release rollout, doesn't read a project's baseline config yet (no consumer of `resolveBaseline` exists). When consumers are wired (AI-585), `SettingsRollout.afterUpdateMerge` must drop the required checks of workflows a project turned off, or such a repo waits on a check that never reports.
