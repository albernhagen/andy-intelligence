# Build log — status

Status lives in **tickets in project `AI`** (ADR-0047 phase 1). This page keeps only what tickets can't hold yet: pending decisions and blockers. What happened and why goes in the history: [`docs/build-log/`](build-log/), one new file per entry (`YYYY-MM-DD-<slug>.md`).

## Where to look

- **Tickets:** the UI at `https://ai.andybernhagen.com`, or the MCP `status` tool (connector `andy-intelligence`): no key → counts per stage; a key (e.g. `AI-1`) → stage, Definition of Ready gaps, questions, history.
- **Moving a ticket:** Andy, in the UI, any move; cancel and archive also over MCP `cancel_ticket` / `archive_ticket`. Sessions and agents: MCP `move_ticket`, one step forward or back any number of stages, not out of Done or Cancelled (ADR-0163). PRs move their ticket (AI-14): name the key in the branch, or start the description with the ticket link (leading HTML comments and a `_Requested by …_` line are skipped, AI-450); opened → Ready for review, merged → Done, from any open stage (ADR-0067); closed unmerged → In progress + Needs-you.
- **Milestones:** scope and Done when in [`architecture/milestones.md`](architecture/milestones.md) (ARCHITECTURE §12); each milestone's tickets on the roadmap. Terms: [`architecture/glossary.md`](architecture/glossary.md).

## Milestone map (ADR-0060: Milestones in completion order)

Generated from tickets, never edited here (AI-148). Every ticket sits under a milestone epic in project `AI`. MCP `milestone_map` (`project: "AI"`, optional `epic` key) or `GET /api/projects/ai/milestone-map` lists each open epic's tickets: done, in review with the PR, in progress, blocked and on what, not started; "needs Andy" marks Needs-you. The board groups by epic; an epic's panel shows its child tickets. Merged M1 tickets: [`history/m1-merged-slices.md`](architecture/history/m1-merged-slices.md).

## Pending decisions (Andy)

- Epic AI-154: Dependency agent is on hold (ADR-0116: Dependency agent merged as its design; none of AI-157, AI-158, AI-163 to AI-167 starts) until Andy judges whether the AI-399: Dependabot configuration is enough.
- AI-322 UX review: approve the ranked list in [`build-log/2026-11-21-ux-review.md`](build-log/2026-11-21-ux-review.md) (AI-325 to AI-343, all in Ideas) before any is built.
- `autoMerge` on for project `AI`: after a trial of five tickets where the gate's `would_auto_merge` calls are compared with the coordinator's (Andy, 2026-11-10).
- Context sources design (open question 12).
- Final review and handoff, where everything stands and what is next: [2026-11-26-final-handoff.md](build-log/2026-11-26-final-handoff.md) (earlier: [2026-11-23 outcome](build-log/2026-11-23-review-outcome.md)).
- AI-380: GitHub does not enforce code-owner review on kept paths here; only code (`mergeVerdict`) refuses them. Keep that, or make GitHub a backstop: PRs opened by a non-owner identity (works only if the runbook `onboard-a-repo.md` §1b cause check shows `REVIEW_REQUIRED`), or 1 required approval with the App approving non-kept PRs before it merges.

## Blocked on Andy

- AI-555: Merge required PR checks to about 12: right after it merges, apply the ruleset (runbook `onboard-a-repo.md` §1a, renamed checks); same for each managed repo after its baseline update merges.
- Firestore export before the next schema-changing deploy (runbook `ticket-core.md`); the bucket exists.
- M2: Self-hosting: the "Done when" trial (auto-build on), Andy's to start.
- M3: New UI and MCP: local executor part 7 (runbook, live proof) needs Andy's Mac (ADR-0089).
- AI-111: M5.4: First managed project live needs a second repo (runbook `managed-project.md`).
- The OpenRouter and Claude API keys (AI-266, AI-267, AI-269). The Claude key turns on chat (runbook `claude-chat.md`, ADR-0171); the brief and plan steps, the board's Ideate form and a milestone's interview chat once it's on, after applying `infra/control-plane` for the 240 s request timeout (AI-421, AI-432, AI-433, AI-434).
- AI-461: Chat on the Claude subscription: a backup, left off (Andy, 2026-12-01: chat runs on the plan's API credits). Only to turn it on: apply `infra/control-plane` (2 to add, 1 to change), add the token, set the switch (runbook `claude-chat.md`, ADR-0185). Not yet run on Cloud Run.
- AI-498: Show high/critical Dependabot alerts in Needs-you: grant the App "Dependabot alerts: read" and accept it on the installation (runbook `github-app.md` §9); until then Needs-you shows "Can't read … security alerts" per repo.
- AI-565: Control plane holds the Claude token: after merge, apply `infra/control-plane` (5 to add, 1 to change, 0 to destroy), grant the App Secrets and Environments write (runbook `github-app.md` §10), add the token (§11). Until then the setup steps keep the `token` command. AI-564: new repos' settings and `agent` environment are created by the App on the baseline PR merge, using the Administration grant (§8).
- AI-575: Terraform applies never move prod traffic: after merge, apply `infra/control-plane` (3 to add: secret `control-plane-runtime-settings`, its version, the deployer's read; 0 to change; 0 to destroy), then [run Deploy control plane](https://github.com/albernhagen/andy-intelligence/actions/workflows/deploy.yml). Until then deploys warn and keep the current settings.
- What's new: `release-note` as a required check.
- AI-129: M4.23: First overnight run trial: which epic and budget (question in its ticket body); after the first managed project.
