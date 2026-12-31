---
term: Platform fix
order: 3
---

A `bug` ticket in project `ai`, "Fix platform: …", filed when a ticket's build, refine, update from main or fix task fails for the platform's fault (ADR-0237, ADR-0323), or when Andy picks Have the platform fix it. The failed ticket waits on it (`blockedBy`); when the fix is Done a build or refine restarts, and a fix task runs once more on the same commit (ADR-0725).
