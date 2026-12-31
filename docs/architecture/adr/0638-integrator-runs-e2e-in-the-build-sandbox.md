---
title: The integrator runs its e2e command with Bash in the build sandbox
status: proposed (AI-1307; accepted when its PR merges), amended by 0738 (the executor installs a browser first)
date: 2026-12-28
amends: 0352 (the integrator), 0224 (unlisted executor steps run read-only)
---

# 0638 — The integrator runs its e2e command in the build sandbox

AI-1307. ADR-0352 started an integrator task when an epic's last ticket merged, but the executor ran the `integrate` step as an unlisted step (Read, Glob, Grep only, ADR-0224). With no shell, every task reported "didn't run", so M12: Parallel agents on one epic never ran an e2e test.

## Decision

- **Profile:** `integrate` gets its own entry: Read, Glob, Grep and Bash; Edit, Write, MultiEdit, NotebookEdit, WebFetch, WebSearch and Task denied. Bash runs in build's own sandbox, named by `sandboxFrom: "build"` so the two can't drift (offline but the package registries, credentials unset and scrubbed, writes to the checkout and `/tmp/agent`, never unsandboxed). `executor-profile.mjs` refuses the step with no entry or a loosened one (`integrateProblems`).
- **Command:** the run context carries `e2eCommand`, read from the project when the executor fetches it (refused when the project has none). The context job checks it with jq and again with bash by the check-command rules (R-AI-670); any other step carrying it is refused.
- **Workflow:** a new `sandboxed` mode (every editing step, plus `integrate`) gates the sandbox preparation, its live check, the toolchain and dependency install, the credential scrub and `TMPDIR`. Collecting and publishing the change still key on `edits`, so nothing the integrator writes leaves the runner. Agent step 30 minutes, job 40.
- **Cost:** one more helper call (the sandbox check) per integrate task, reserved like a build's.

## Consequences

- An agent task that starts with no click from Andy now has a shell, bounded by the same sandbox as a build ([R-AI-857](../../security/risks/R-AI-857.md)).
- A suite that needs more than the package registries (browser downloads, other hosts) can't pass in the sandbox: the task reports "didn't run" with a blocker. Pre-installing browsers outside the sandbox would run package code with credentials nearby, so it is a separate decision.
