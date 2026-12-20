# 2026-12-20: Plan change and breakdown approvals read once per batch (AI-895)

**What:** on Dec 13 one milestone interview accept read 4.5k Firestore documents and one epic breakdown approval 3.9k. The interview is gone (AI-959); its successor, plan change approval, sends tickets on the same way. Sending each approved ticket on (Ready, or Up next when it misses the Ready checklist) cost, per ticket: the whole Ideas lane to rank an Up next entry, and a wake of the build queue that reads every project and the project's lanes.

**Change:** `TicketService.sendOn` (was `sendOn` in `send-on.ts`) sends the batch in one pass: the Up next lane is read once for the ranks, and the build queue wakes once at the end. Ranking a ticket into Up next now reads only the Up next lane, not all of Ideas. A resumed breakdown approval reads only the epic's children, not the whole project, to find tickets it created but didn't record.

**Measured** (`apps/api/src/approval-reads.test.ts`: 200 other tickets, 10 projects, auto-build and auto-refine on, half the drafted tickets missing the checklist): plan change approval of 3 epics and 15 tickets, about 1,240 reads before and 150 after; breakdown approval of 8 tickets, about 620 before and 70 after. The test fails at 300.

**Not changed:** each ticket's create still reads its parent and recomputes the epic's state (a few reads each); a resumed plan change approval still reads the project's tickets once.
