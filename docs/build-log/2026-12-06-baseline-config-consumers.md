# 2026-12-06: Update PRs, drift and rulesets honor baseline config (AI-585)

Epic AI-581, after AI-582 (the model, ADR-0217). AI-586 (the screen) is built in parallel.

- Drift and update PRs read the project's config: off and keep-local paths are skipped by `planBaselinePr` (`skip`) and listed as `deviations` with reasons on the Baseline page and in the update PR.
- "Baseline moved since you kept yours": the kept path's source file at `keptAtVersion` vs the latest, one read each (at most 10 a repo), with a compare link anchored at the file.
- `.andy/baseline.json` gets `overrides` (left out when nothing deviates, so older records keep their text); a mismatch is Record drift the App fixes.
- Settings rollout: `configFor(..., { project })` drops off workflows' checks and off rules; kept-local rules use the live rule (`wantFor`).
- Paused projects get `paused` from `autoUpdate`.
- A config read failure never falls back to "follow everything": the read shows an error, the update PR and the rollout fail for that repo.
- Not done: the CLI's `check` and `apply` don't read the config (ADR-0217: nothing reads a deviation from the repo); a config-only change at the same baseline commit can hit an existing `baseline/update-<sha7>` branch.
