---
id: R-AI-72
severity: medium
status: mitigated
owner: Andy
---

# R-AI-72

**Risk:** Sync runs (AI-72, ADR-0083) push to open agent PR branches, and since AI-715 (ADR-0246) to session PR branches (`claude/<name>`, `<KEY>/<name>`) linked to a ticket, with the App token on every move of `main`, without a person starting them. The agent reads both sides of each conflict (repo text written by agents and people) and could resolve one so the PR's meaning changes, or the push could overwrite work on the branch.

**Mitigation / next step:** Only PRs a build run opened, on its own branch, or a non-draft session PR linked to a ticket on a branch in `SYNC_BRANCH` (checked by the control plane, the executor's context job and the publish script; never main, `epic/*` or other branches); only when GitHub reports a conflict; one run per PR, 10 a day (a commit's first platform failure isn't counted, ADR-0747); pause, quota and the global cap apply. A build's sandbox, scrub and token rule. No install from a tree whose manifests, lockfiles or `.npmrc` differ from `main`'s. The executor reruns the checks; the publish job checks the patch against build path rules and pushes a two-parent fast-forward merge (never force). Checks and both reviews rerun on the new head. Detail: agents-and-executors file. Residual: the checks verdict stops an honest-but-wrong agent, not a hostile one; `AI` PRs merge by hand, Andy or the coordinator (`autoMerge: none`).
