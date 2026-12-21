# 2026-12-21: A CLI tag for every baseline change (AI-973)

**Problem.** The control plane tags the CLI only when a PR bumps `BASELINE_CLI` (AI-416). Nobody bumped it after v1.3.0 (2026-12-01), so `npx …#v1.3.0 apply albernhagen/medi` applied the ruleset v1.3.0 ships: the per-tool required checks that AI-554 and AI-555 merged into `check`, `codeql` and `scans`. It reported `ruleset: ok`, and every MEDI PR waits on checks that never report.

**What merged.** `scripts/cli-pin.test.mjs` (in `pnpm test`, so in the required `check` job) fails a change that touches what the CLI ships (`platform/baseline/**` less tests, `scripts/git-env.mjs`, `scripts/postinstall.mjs`) unless `BASELINE_CLI` pins a newer tag. The control plane then cuts that tag on merge, as before. It also fails when a live doc (README, `docs/` less build log, spikes and ADRs) shows the command with another tag. Tests that spelled `#v1.3.0` now use the constant, so a bump touches only the pin, the domain copy and docs.

**Why not tag in the control plane on any baseline change.** A tag at a merge commit whose `BASELINE_CLI` still names the old tag would run new code with `--ref` defaulting to old files, breaking the "code and files share one tag" anchor (R-AI-409).

**Also in this PR (kept paths, so Andy merges).** `BASELINE_CLI` is `v1.4.0` in `platform/baseline/files.mjs` and `packages/domain/src/onboarding.ts`, and live docs name it; the App creates the tag on merge. `apply` (not `onboard`, which writes the record at its own `--ref` first) calls `cliFreshness` in `platform/baseline/baseline.mjs` before reading or writing settings, also under `--dry-run`. It compares the CLI's tag with the commit in the repo's `.andy/baseline.json` (`repos/<source>/compare/<tag>...<version>`): `ahead` or `diverged` refuses with exit 1; no record, the source repo, or a failed read or compare warns and goes on.

**Andy, after merge:** run `npx -y github:albernhagen/andy-intelligence#v1.4.0 apply albernhagen/medi` and confirm protect-main requires `check`, `codeql`, `scans`, `security-review`, `adversarial-review`.
