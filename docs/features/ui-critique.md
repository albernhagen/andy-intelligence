# UI critique

Before a change to a screen is first pushed, its author critiques each screen the change touches and fixes the worst findings (AI-1241). It came out of the AI-1237: Trial Impeccable design checks on the web UI spike: the critique rubric was worth keeping, the tool was not installed.

**How it works:** it is a procedure, not a CI check. [`pre-push-review.md`](../../platform/procedures/pre-push-review.md) step 3 sends the author to [`ui-critique.md`](../../platform/procedures/ui-critique.md) when the diff changes a screen, so sessions reach it through `ship-pr.md` step 6 and build tasks through `build.md` step 5. The author walks each changed screen as a staff engineer, scores Nielsen's 10 heuristics 0 to 4, counts the options at each decision point (more than 4 is a finding), and lists findings P0 to P3, each tagged copy, remove or layout with a fix, judged against the design file (`apps/web/design.md` here). P0 and P1 are fixed in the PR. Managed repos get it as `docs/ui-critique.md`, an AGENTS.md line from the template, and catch-up `agent-rules-ui-critique` for existing repos.

**How to use:** nothing to turn on. The PR's How verified carries a `UI critique:` line with the screens, scores and finding counts.
