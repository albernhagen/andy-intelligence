---
term: Post-deploy check
order: 7
banned: verify (tasks?|steps?|reports?|routes?|runs?) => post-deploy check
---

After a deploy and its health check, an agent checks the live app, without signing in, against the ticket's criteria ticked under **Checked after deploy** (`postDeployCriteria`, judged at refine), and moves it out of Verifying (`verify` step). A ticket with none ticked gets no post-deploy check and goes to Done as deployed, not verified (ADR-0270).
