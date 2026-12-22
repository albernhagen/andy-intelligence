---
title: The preview-check task gets a browser that reaches only the PR's preview host
status: proposed
date: 2026-12-22
amends: 0159 (verification run: browser checks, for previews only)
---

# 0424 — The preview-check task gets a browser that reaches only the PR's preview host

AI-878. ADR-0159 left browser checks for later. A PR preview (`pr-<n>` tag on `<service>-preview`, ADR-0114) can now be checked before merge by `platform/procedures/preview-check.md` (AI-877), as the invoke-only identity `<service>-pr-check` (ADR-0386). This decides how the executor runs that agent.

## Decision

| What          | Decision                                                                                                                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target        | The context job runs `scripts/executor-preview-check.mjs --target`: the URL must be `https://pr-<n>---<service>-preview-…run.app` for the project's own service (and the task's PR). Anything else stops the run before a token is minted.                                                                 |
| Tools         | A `preview-check` entry in `platform/executor/profile.json`: Read, Glob, Grep, and Bash only as `node /tmp/preview-check/preview-browser.mjs …`. Edit, Write, MultiEdit, NotebookEdit, WebFetch, WebSearch and Task denied.                                                                                |
| Network       | Bash runs in the sandbox with a strict allowlist of `${PREVIEW_HOST}` alone: no npm, no stack registries. The runner also aborts every browser request to another host.                                                                                                                                    |
| Fail closed   | `executor-profile.mjs` refuses the step with no entry of its own (it never runs under `unlistedStep`), without a valid `--preview-host`, or with an entry that allows Edit, Write or WebSearch, auto-allows Bash, lets Bash out of the sandbox, or lists another host (`previewCheckProblems`).            |
| Credential    | The job federates as `<service>-pr-check` (environment `preview-check`, ADR-0386) and mints an ID token for the preview service's URL into `/tmp/preview-check/token`. The runner sends it only to the preview host. The Read tool is denied that file.                                                    |
| Output        | Screenshots go to `PREVIEW_ARTIFACTS_DIR`. After the agent, `executor-preview-check.mjs --collect` copies only PNG files (at most 20, 5 MB each, no symlinks) to the upload folder, which the workflow uploads as an artifact, and refuses a verdict naming an uncollected screenshot or carrying a token. |
| Local runner  | None: it was removed (ADR-0294, ADR-0376), so every task runs on GitHub Actions.                                                                                                                                                                                                                           |
| Who starts it | Nobody yet. A later ticket wires dispatch and where the verdict goes; the control plane validates it with `previewCheckVerdictFor`.                                                                                                                                                                        |

The profile entry and the workflow job are kept paths (ADR-0124, ADR-0413); Andy adds them by hand from `docs/runbooks/preview-check.md`.

## Considered options

| Option                                             | Cost                                                                                                                             |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Sandboxed Bash for one runner command (chosen)** | The sandbox's proxy, not the runner, is the network control; the token sits in a file the sandbox can read                       |
| `gcloud run services proxy` on localhost           | The sandbox gives each command a private network, so a proxy outside it can't be reached; inside it, gcloud would hold the login |
| Browser via an MCP server outside the sandbox      | A second process the profile can't hold; `allowManagedMcpServersOnly` would need loosening                                       |
| WebFetch only, as verify                           | No JavaScript, no screenshots; most UI criteria can't be checked                                                                 |

## Consequences

- Good: an agent can check a PR's UI against its criteria before merge, with screenshots as evidence, and can reach nothing but that preview.
- Bad: the agent's sandbox can read a one-hour ID token that invokes the preview. The network allowlist keeps it from leaving except in the verdict, which the collect step checks for tokens. Risk: [R-AI-878](../../security/risks/R-AI-878.md).
- Managed projects get it from the shared executor once Andy adds the kept pieces; each needs the `preview-check` environment and `GCP_PREVIEW_CHECK_SA` from ADR-0386.
