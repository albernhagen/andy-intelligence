Ticket: <!-- https://ai.andybernhagen.com/p/<project>/t/<KEY>; PR title: `<KEY>: <ticket title>` -->

<!-- Release note (ADR-0121), shown on What's new; CI checks the caps. Delete "Needs you" if none. -->

What changed: <!-- one plain sentence, ≤ 25 words: what Andy can now do or see -->
How it works: <!-- ≤ 45 words: the mechanism -->
Needs you: <!-- ≤ 25 words: a step only Andy can take -->

## Summary

<!-- Required, like Risks and How verified (the `release-note` check): what this PR changes, in plain words. -->

## Why

<!-- Ticket as `ID: title`, e.g. "M1.2: Ticket core", and its "Done when". Never a bare ID. -->

## Risks

<!-- Required: what could break and how badly, or "None". -->

## How verified

<!-- Required: the tests, checks or steps that show it works. -->

## Assumptions

## Managed projects (ADR-0031)

<!-- A platform feature or guardrail: how managed projects get it (baseline file, action, control plane) or why not. Else "n/a". -->

<!-- Must existing managed repos adapt by hand (config, code, a convention)? Add an entry to platform/baseline/catch-up.json and name its id; CI checks this line (AI-522). Changed template/AGENTS.md.template? Name an id, or give a reason: "none: wording only" (AI-1219). -->

Catch-up: <!-- the catch-up.json id, or none -->

## Security (ADR-0025)

<!-- Trust boundaries, entry points, credentials, IAM, workflow permissions, or dependencies touched? Say which, or "none". -->

## Docs (ADR-0022)

<!-- Tick each box or mark it n/a. Unticked means not done. -->

- [ ] `README.md` — commands, env vars, layout
- [ ] `docs/architecture/` — design/scope/plan: the topic file; `ARCHITECTURE.md` only if intent, components or milestones change
- [ ] ADR added or status updated
- [ ] Runbook — manual steps
- [ ] `docs/build-log.md` — decisions, blockers; new entry file in `docs/build-log/`; ticket in project `AI` named in "Why"
- [ ] `docs/security/` area file and risk file in `docs/security/risks/` — trust boundary / IAM / credentials changed
- [ ] `AGENTS.md` / `docs/BUILD-PROMPT.md` — agent rules
