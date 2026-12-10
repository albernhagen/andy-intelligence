---
term: Post-deploy check
order: 7
banned: verify (tasks?|steps?|reports?|routes?|runs?) => post-deploy check
---

After a deploy, an agent checks the live app against the ticket's acceptance criteria and moves it out of Verifying (`verify` step).
