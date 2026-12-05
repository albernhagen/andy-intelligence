---
title: Accepting a config proposal has the App open the PR that adds its rule to AGENTS.md; Andy merges it
status: proposed
date: 2026-12-05
amends: 0097 (accepting no longer only records agreement)
---

# 0208 — Accepted config proposals open the rules PR

AI-540 (epic AI-532). ADR-0097 left applying an accepted proposal to "M4 config editing": Accept recorded agreement and Andy copied the text into `AGENTS.md` by hand. That manual step is against automation by default (Andy, 2026-12-04), and near-identical cards stacked in the inbox.

## Decision Outcome

| Topic          | Decision                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who writes     | The App (`CodeHost.proposeFile`, as the brief PR) commits the target file on a new `agent-rules/<first id>-<hash of the batch's ids>` branch in the project's first repo and opens one PR. Never `.github/` or `.claude/` (`FileProposal` refuses them).                                                                                                                    |
| What it writes | The current file with each accepted rule appended after a blank line. A findings proposal's examples (reviewer titles, untrusted) stay out of the file and the PR body; only the kind slug, counts and PR refs (structured fields) go in. Rules already in the file are skipped; none new: no PR.                                                                           |
| Who merges     | Andy. `AGENTS.md` is a kept path (ADR-0124, `merge-paths.ts`): no merge mode, gate or `merge_pr` merges it on its own.                                                                                                                                                                                                                                                      |
| Order          | The PR opens first; only then is each change marked `accepted` with `pullRequest` (new defaulted field). A failed PR leaves every change pending. A branch that exists (the same batch twice) is refused. Once the PR is open, a change that fails to mark (decided meanwhile, a store error) is logged and left out; the rest are marked and the PR link still comes back. |
| Groups         | Changes to one project's one file show as one inbox card with Accept all (one PR) and Reject all. `POST /api/config-changes/decide` `{ids, decision}` (≤ 10 ids, one project and file) and MCP `accept_config_change` / `reject_config_change` `ids`.                                                                                                                       |
| Catch-all kind | Findings of kind `other` (the review schemas' "nothing fits") are never proposed: their repeats teach no rule. Accepting one still pending from before is refused (reject it).                                                                                                                                                                                              |
| Caps           | None new: user-initiated (ADR-0191 covers automatic spend). At most 10 pending per project bound one decision.                                                                                                                                                                                                                                                              |

### Consequences

- Good: Accept ends in a reviewable PR; no hand copying.
- Bad: one more App write into project repos, of agent-rules text; bounded by owner-only Accept, fixed system-written text and Andy's merge (R-AI-540).
