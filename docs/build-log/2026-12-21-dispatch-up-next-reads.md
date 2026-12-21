# 2026-12-21: A ticket change no longer re-reads Up next (AI-1040)

**What:** in the Dec 20 19:51 UTC alert hour, every ticket change (create, answer, move, accept) started a dispatch that read about 470 documents: the Up next tickets (~178), each one's refine tasks (~167) and questions (~95). 38 dispatches were 30% of the hour, and the cost grew with Up next.

**Change:** the refine dispatcher keeps each Up next ticket's refine tasks between dispatch events (`refine-runs-seen.ts`). A ticket is read again only when it has a task in flight (from the active list dispatch already reads) or a refine task ended since the last event (one read of tasks ended since, at most 100, else all are read again; entries kept 6 hours). Held gaps are asked only for tickets that have one; the day's questions are read once per event, not once per ticket. Up next comes from the ticket snapshot on a new instance too, by loading the stored snapshot; with none stored the narrow query stays, and the miss is remembered for 10 minutes.

**Measured** (`apps/api/src/dispatch-reads.test.ts`, warm instance, one ticket change): 69 reads with 10 Up next tickets and 209 with 80 before; 50 for both after (the build lanes AI-315 already bounded). The test fails if the two differ.

**Not changed:** the first dispatch on a new instance still reads each Up next ticket's refine tasks once; the project's open questions are still read once per dispatch.
