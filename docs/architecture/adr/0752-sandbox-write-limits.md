---
title: The build sandbox write-denies the folders Claude Code leaves open, and the agent's folder leaves /tmp
status: proposed (AI-1490; accepted when its PR merges)
date: 2026-12-31
amends: 0063 (the build sandbox's writable paths), 0235 (the Go module cache is read-only inside)
---

# 0752: The build sandbox write-denies the folders Claude Code leaves open

AI-1490. The design says a sandboxed command writes only to the checkout and the agent's scratch folder. In practice it could write to more. With `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, which removes credentials from shell commands, Claude Code mounts several top-level folders writable on Linux ([claude-code#113590](https://github.com/anthropics/claude-code/issues/113590)). Tried here on 2.1.332, the version we pin, and on 2.1.358, the latest: both do it, and without the variable neither the folders nor the writes are open.

## Decision

- **Deny them in the profile.** `denyWrite` names `/tmp`, `/var`, `/opt`, `/run` and `/mnt` for every task that uses build's sandbox. The preview check gets the same list without `/tmp`, where its own two folders are.
- **Deny the other homes when the profile is built.** `/home` is left open too, and the runner image ships more than one folder there. `executor-profile.mjs` lists them and denies each but the user's own, which holds the checkout and which Claude Code hides already.
- **The agent's scratch folder is `/agent`, not `/tmp/agent`.** A `denyWrite` beats an `allowWrite` inside it, so nothing under `/tmp` can stay writable while `/tmp` is denied. `sudo install -d` makes the folder before the agent, and its parent belongs to root.
- **The credential scrub stays on.**
- **Proof:** `sandbox-self-test` tries each folder from inside, then looks for the files from outside the sandbox, on the runner.

## Rejected

- **Turn the scrub off:** the model credential would rest on one list of blocked variables, with no process isolation behind it.
- **Leave `/tmp` open and make the tools root-owned:** every new tool or cache would need its own rule, and later steps keep temporary files there.
- **A newer Claude Code:** the latest version has the same fault.

## Consequences

- A program that writes to a fixed path under `/tmp` instead of reading `TMPDIR` now fails inside the sandbox. The self-test runs this repo's lint, types, tests, build and a browser test there.
- If Claude Code opens another folder in a later version, the self-test catches it only for the folders it tries. It runs on every Claude Code bump.
- Managed projects get it from the shared executor workflow, with no change in their repos.
- Risk: [R-AI-1490](../../security/risks/R-AI-1490.md).
