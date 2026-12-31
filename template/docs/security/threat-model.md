---
version: 1
last_reviewed: never
reviewed_by: —
---

# Threat model

The overall picture. A PR that adds or changes a trust boundary, entry point, credential or IAM grant writes it in its area's own file, `docs/security/<area>.md`, and a new risk in its own file in `docs/security/risks/` (format under Open risks), so parallel PRs don't collide. Edit this file only when the overall picture changes, or to fix a row it already holds. The per-PR security review reads all three.

Severity: `critical` (exploitable now, big blast radius) · `high` (exploitable with modest effort, or big blast radius) · `medium` (needs an unlikely precondition) · `low` (defense in depth).

## Assets

| Asset              | Where                                    | Why it matters                           |
| ------------------ | ---------------------------------------- | ---------------------------------------- |
| Repo `main` branch | GitHub                                   | Code that ships                          |
| Review token       | Actions secret `CLAUDE_CODE_OAUTH_TOKEN` | Quota theft; tied to the owner's account |

## Trust boundaries and entry points

| Entry point                      | Who can reach it                  | Authn/authz                                              | Note                                             |
| -------------------------------- | --------------------------------- | -------------------------------------------------------- | ------------------------------------------------ |
| GitHub Actions on `pull_request` | Anyone who can push a branch here | Workflows run the PR's own caller files                  | Fork PRs get no secrets                          |
| Review agents                    | PR diff (untrusted)               | Read/Glob/Grep only; procedures from the pinned baseline | Prompt injection in the diff is itself a finding |

## Credentials and identities

| Credential                | Holder         | Scope               |
| ------------------------- | -------------- | ------------------- |
| `CLAUDE_CODE_OAUTH_TOKEN` | Actions secret | Model requests only |

## Mitigations in place

- Project baseline: `main` ruleset, required checks, secret scanning + push protection, Dependabot, read-only default workflow token, actions pinned to SHAs.

## Open risks

A new risk is its own file, `docs/security/risks/R-<TICKET-KEY>.md` (add `-2` for a ticket's second one). The weekly security review fails on a file in another format:

```markdown
---
id: R-<TICKET-KEY>
severity: medium
status: open
owner: <name>
---

**Risk:** <what can go wrong>

**Mitigation / next step:** <what holds it, or what to do>
```

`id` is the file name without `.md`. `severity` is `critical`, `high`, `medium` or `low`; `status` is `open`, `mitigated`, `accepted` or `closed`. Never delete a file: close it. The table holds only risks recorded here before.

| ID  | Risk | Severity | Status | Owner | Mitigation / next step |
| --- | ---- | -------- | ------ | ----- | ---------------------- |
