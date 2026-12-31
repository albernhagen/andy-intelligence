---
title: The executor installs a browser before sandboxed agent tasks
status: proposed (AI-1469; accepted when its PR merges)
date: 2026-12-31
amends: 0072 (dependencies installed outside the sandbox), 0638 (the integrator runs its e2e command in the build sandbox)
---

# 0738 — The executor installs a browser before sandboxed agent tasks

AI-1469. Build, fix, update-from-main and integrator tasks had no browser, so an agent wrote screens without seeing them and learned from CI that a browser test broke. ADR-0638 left installing one, outside the sandbox, as a separate decision.

## Decision

- **When:** before the agent, in every sandboxed task whose repo has `@playwright/test` in the root `pnpm-lock.yaml`. Other repos download nothing.
- **What runs outside the sandbox:** `scripts/executor-browser.mjs` reads the exact version from the lockfile (a sync or fix gets here only with the default branch's), installs the platform's own copy of `playwright` from npm with install scripts off, and runs its installer for Chromium and the system libraries. No project code and no credential in that step.
- **Where:** `/tmp/agent-browser`, handed to root, so the agent's commands can read it and not change it. The sandbox hides `/etc`, so the font settings are copied there too. `PLAYWRIGHT_BROWSERS_PATH` and `FONTCONFIG_FILE` point the agent at them.
- **Sandbox unchanged:** same network list, credential scrub and write rules. There is no extra block on the browser: it reaches what the agent's shell already reaches, and launch flags would be the agent's to change.
- **A failed install warns** and the task goes on without a browser. CI runs the same tests, so nothing merges unchecked.
- **Proof:** `sandbox-self-test` opens a localhost page, is refused an outside one, and passes one of the web app's own browser tests.

## Rejected

- **The project's own Playwright as the installer:** runs project-installed package code outside the sandbox.
- **Adding Playwright's download host to the sandbox:** widens the network list for every command.
- **Failing the task when the download fails:** an outage would stop backend work too.

## Consequences

- Each sandboxed task in a repo with Playwright spends about 12 seconds (measured on the runner) installing a browser, backend work included.
- The job that later holds the model credential runs one more third-party installer. The preview check already does the same in its own job (ADR-0424).
- Managed projects get it from the shared executor workflow, with no change in their repos.
- Risk: [R-AI-1469](../../security/risks/R-AI-1469.md).
