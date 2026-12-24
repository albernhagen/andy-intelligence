# Platform findings in managed projects

A review finding on a platform-managed file that a managed project's PR didn't change no longer holds that PR; it goes to project AI as platform feedback instead (AI-684, ADR-0562).

**How it works:** a managed repo carries platform-managed files (workflows, lint config, `scripts/eslint-split.mjs` and the rest of the baseline manifest's `managed` list), and its agents can't fix those: the next platform files update overwrites their edit. When a review finds a problem in one of them and the PR didn't change it, the review comment lists it under **Platform findings**, and it doesn't fail the review check or count for the merge. The PR's own findings still do; on the platform's own repo nothing changes. The control plane files one bug in project AI's Ideas, "Platform feedback from `<KEY>`: review finding on `<file>` (`<kind>`)", linking the PR: none while one with that title is open, at most 3 a day per managed project. Code: the gate's rule in `scripts/review-platform.mjs` (used by `scripts/review-gate.mjs` and the `agent-review-finish` action); the control plane's in `packages/domain/src/review-platform-findings.ts`, called from `POST /review/findings`.

**How to use:** nothing to do. Fix the file in this repo from the filed ticket; the next platform files update carries it to every managed project.
