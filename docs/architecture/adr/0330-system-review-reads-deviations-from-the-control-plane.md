---
title: The system review reads baseline deviations from the control plane, not only the repo mirror
status: proposed
date: 2026-12-20
---

# 0330 — The system review reads baseline deviations from the control plane

AI-627, a follow-up from the AI-587 security review.

## Context and Problem Statement

The weekly system security review lists a repo's baseline deviations (files and ruleset rules a project turned off or keeps its own version of, with Andy's reasons) from the repo's `.andy/baseline.json` `overrides`. That file is a mirror the update PR writes (ADR-0217), but anyone who can commit to the repo can edit it, so a security-relevant `off` can be hidden from the review. The review's agent job must hold no OIDC token or control-plane credential (ADR-0043).

## Decision Outcome

1. **A read-only public route.** `GET /github/baseline-deviations` answers the caller's own repo's deviations from the control plane's config, resolved and shaped as the update PR mirrors them (floor and stale entries left out). It issues no token.
2. **Same caller rule, own audience.** The caller proves itself with an Actions OIDC token whose audience is the service URL plus the route's path, then passes the system review rule of `/github/token` (ADR-0197). `/github/token` accepts only the bare service URL, so neither route accepts the other's token.
3. **Only the `changes` job asks.** The review's `changes` job (no agent) fetches the answer and hands it to the review job as data. The agent job's credentials don't change.
4. **Compare, then list the control plane's.** `platform/baseline/deviations.mjs --control-plane <answer>` lists the control plane's deviations and names every mirror mismatch as a finding. A missing answer or a refusal falls back to the mirror and is named as a finding too.

### Consequences

- The workflow change is in `.github/` (a kept path): Andy applies it by hand (`docs/runbooks/security-review.md`). Until then every run says the mirror wasn't compared.
- A config change whose update PR hasn't merged shows as a mismatch for that week; the review judges it.
- Risk: [R-AI-627](../../security/risks/R-AI-627.md).
