---
title: Up to 50 PRs may wait in a project before auto-build stops
status: proposed (Andy asked for it on 2026-12-31; accepted when its PR merges)
date: 2026-12-31
amends: 0079, 0248, 0461 (the limit on waiting PRs, 10 to 50), 0246 (PRs one update-from-main tick checks)
---

# 0740 — Up to 50 PRs may wait in a project before auto-build stops

AI-1491. Auto-build stops in a project once 10 agent PRs wait for Andy's merge or the merge check, counting agent tasks in flight (ADR-0461). On 2026-12-31 MEDI stopped on it overnight with 10 PRs waiting for Andy and Ready tickets left. Andy asked to raise it to about 50.

## Decision Outcome

- **The limit is 50 per project** (`MAX_PRS_WAITING_PER_PROJECT`), for every project. What counts toward it is unchanged (ADR-0461).
- **The In flight view reads at most 60 in-review tickets**, the limit plus 10, not twice the limit. It and the dispatcher read only build tasks, the only ones the count uses.
- **An update-from-main tick always checks up to 10 session PRs**, beside its 20 agent PRs. The two shared 20 reads, so 20 open agent PRs would have left session PRs none.
- **The hourly open PR pass takes the next 20 tickets each hour** when more than 20 are in a PR stage. It took the 20 least recently updated, and PRs waiting for Andy don't change, so the same 20 would have filled every pass.

### Consequences

- Good: a project keeps building while Andy is away.
- Bad: more open PRs conflict with each other more often, and each update from main spends subscription quota. The daily limit per PR, the limit on tasks at once and the quota pause still bound it.
- Bad: a tick may read 30 PRs from GitHub, up from 20.
- The To merge list still reads the first 20 in-review tickets and says when it left some out.
