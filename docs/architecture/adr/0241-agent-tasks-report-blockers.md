---
title: Agent tasks report blockers as data - read first by the failure classifier, a hint until two tickets repeat one
status: proposed
date: 2026-12-09
amends: 0236 (agent words never make a cause the platform's), 0237 (what files a platform fix)
---

# 0241 — Agent tasks report blockers as data

AI-669: Agent tasks report blockers as structured data (epic AI-667, harness audit Dec 8). On MEDI-12 all three build tasks named the blocked Go proxy, the read-only `.idea/` and the lint permission error in prose; the classifier (ADR-0236) had to guess from text, and the platform retried blind.

## Decision Outcome

| What                | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Field               | The build, fix, sync, verify and refine result schemas get an optional `blockers` list: each a `kind` (`sandbox_network`, `sandbox_path`, `missing_tool`, `missing_credential`, `other`) and one line of `detail` (≤ 300 chars, ≤ 5 entries). Never a secret value or file contents (procedures and schema say so).                                                                                                                                                                                          |
| Reading             | Lenient (`blockersOf`): a long detail is cut to one line, an unknown kind becomes `other`, junk entries and repeats are dropped. Blockers never reject a result, and are read even when the rest of the result fails its check.                                                                                                                                                                                                                                                                              |
| Stored              | `Run.blockers` (additive, default empty); the ticket page's agent task page lists them as plain text; MCP `get_run` returns them.                                                                                                                                                                                                                                                                                                                                                                            |
| Classifier          | Order: lost runner, deadline, the executor's or control plane's own reason (it alone proves a platform fault), then **blockers**, then patterns on the agent's report and failed checks. Sandbox kinds → `sandbox_blocked`; missing tool or credential → `setup_failed`; `other` names no cause (patterns decide; with nothing else, it is the `unknown` cause's evidence). The deciding blocker is kept on `RunFailure.blocker`. A blocker alone never sets `platform`: agent text stays a hint (ADR-0236). |
| Grouping (ADR-0237) | A build failure decided by a `sandbox_network`, `sandbox_path` or `missing_tool` blocker files a platform fix only when another open ticket in the same project is flagged after a build failure with the same signature (cause + folded evidence). Then one fix ticket holds all of them, instead of one Needs-you row per ticket; later builds failing with it wait on the open fix. Same caps: one open fix per signature, 3 per project per 24 h. `missing_credential` and `other` are never grouped.    |

### Why two tickets, not one

One task's words are untrusted: a ticket's text could steer an agent into reporting a sandbox block to get the platform's sandbox loosened. The same blocker reported by builds of two different tickets is much less likely to be steered. Even then, the fix is an ordinary capped build whose PR passes review and the gate; sandbox profile and executor files are kept paths (Andy merges, ADR-0224).

### Consequences

- Good: causes come from what the agent saw, not a regex over prose; repeats across tickets become one platform fix.
- Good: the task page and MCP show what blocked a task in one line each.
- Bad: an agent can still misreport a blocker; it only changes the cause shown and, after a repeat, files a capped fix ticket.
- Risk: [R-AI-669](../../security/risks/R-AI-669.md).
