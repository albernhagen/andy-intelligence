---
title: GitHub calls and agent task minutes per project and day on Insights
status: proposed (accepted when merged)
date: 2026-12-22
---

# 0451 — GitHub calls and agent task minutes per project and day

AI-1060. Every project shares the GitHub App's hourly call limit and the Claude subscription, and nothing showed which project used them: the `github calls` log line (AI-917) names callers, not projects, and lives only 30 days in the logs. Limits per project can't be set without the numbers.

## Decision Outcome

- **GitHub calls are stored per project and UTC day.** The call meter (`apps/api/src/github/call-meter.ts`) counts every call under the project its work is for, read from the same async context as its caller (`currentProject` in `read-meter.ts`): a project route (`/api/projects/<id>/…`), an MCP tool's `project` or `ticket` argument, a webhook's repo's project, a dispatch's project. Calls made for no project (hourly sweeps over every project, App setup) count under the platform. Once a minute, with the log line, the counts are added to `codeHostCallDays/{project}|{day}` with blind increments: one write per project and day per flush, in one batch, no read. A failed write is logged and its counts are kept in memory for the next flush; the GitHub call never sees it.
- **Kept 90 days** by a Firestore TTL policy on the record's `ttl` field (`infra/control-plane`, like `codeHostEvents`).
- **Agent task minutes are not stored twice.** They are summed from the stored agent-task day records (ADR-0227), which gain `agentMinutes` (start to end of each task that ended that day). A record from before this reads as stale and is rebuilt once on its next read.
- **Insights reads both** through the dashboard read: each project's last 14 UTC days (whatever weeks are picked), all projects' sum, and on the all-projects view the platform's calls. The same answer reaches MCP `dashboard`. Projects the caller can't read are left out, as for every dashboard figure.
- Nothing is removed: the per-caller log line stays for finding which route spends calls; the record answers which project does.

### Consequences

- Good: the numbers per project behind any future per-project cap; small storage (one document per project and day), no new read path, no new route.
- Bad: work started without a project in its context (a background sweep) counts as platform even when it acts on one project. An instance that stops between flushes loses up to a minute of counts. A cached dashboard (at most 5 minutes) can lag the call count.
