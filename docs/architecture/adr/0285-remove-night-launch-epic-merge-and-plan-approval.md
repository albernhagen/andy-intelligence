---
title: Remove night launch, the epic merge mode and ticket plan approval
status: accepted, amended by 0298 (old plan flags settle themselves) and 0706 (the platform adds the packages a build needs)
date: 2026-12-11
supersedes: 0049 (overnight runs), 0107 (night merges into the epic branch)
amends: 0050 (plan approval policy), 0124 (the `epic` merge mode), 0134 (the `mode_epic` wait), 0156 (plan-named packages)
---

# 0285 — Remove night launch, the epic merge mode and ticket plan approval

AI-769 (epic AI-764). Three paths were built and never used: no project ever launched a night (AI-129, the first overnight run, never happened), no project had merge mode `epic`, and every project had plan approval `none` (checked over MCP on 2026-12-11 before removal). Each one kept code, settings, screens, MCP tools and tests alive and made the dispatcher, the gate and the executor harder to read.

## Decision Outcome

- **Night launch goes.** The Plan the night screen, the night launch store, night merges into `epic/<key>` branches, the morning report and the MCP tools `launch_night`, `night_status` and `stop_night` are removed. The App no longer creates, merges into or deletes epic branches; the executor only ever builds on the default branch.
- **The `epic` merge mode goes.** Merge mode offers Manual, Low risk and Merge when green. A stored `epic` (project or ticket override) reads as Manual, so nothing merges that Andy hasn't seen. Inputs refuse `epic`.
- **Ticket plan approval and the `plan` step go.** The `planApproval` setting, `approve_plan`, `reject_plan`, the plan-decision route and the plan procedure are removed. A stored `planApproval` is ignored. Every build writes its own plan into the PR as before (build procedure step 1).
- **New packages.** The plan step was how a build got packages the repo lacked (ADR-0156). Now a build that needs one stops, names it in `neededPackages`, and the ticket goes to Needs-you listing the packages; Andy adds them in his own PR and starts the build again. The executor's `deps` job stays in the workflow but never runs (the context no longer sends packages); AI-796: Remove the dormant executor deps job removes it.
- History stays readable: old Needs-you causes (`night_skipped`, `night_report`, `plan_review`, `plan_rejected`), the `mode_epic` wait and the `plan` run step stay in the enums so stored records parse. Old plan flags now offer Start build.

## Consequences

- Less code on the dispatcher, gate, run service and executor; fewer settings and MCP tools.
- A build that needs a new package takes one more PR from Andy instead of a plan approval.
- An overnight run, if wanted again, starts from a new design, not from this code.
