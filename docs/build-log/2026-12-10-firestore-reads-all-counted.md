# 2026-12-10: Every Firestore read counted; repeat dashboard calls read one document (AI-710)

**Measured (Dec 8–9, 48 hours, before AI-708 deployed):** Firestore billed 1.3 to 4 times what the read log counted; in busy hours the log saw 55 to 60% of billed reads. 93% of billed reads were queries. Requests that read 300 or more documents (a first load of the inbox, roadmap or board, and MCP `status`, `dashboard` and `board`) were 59 of 12,688 log lines but 33% of metered reads, about 900 to 1,500 reads each. Most came from page loads on an instance that was already running; about half within two minutes of an instance start (opening the app wakes one). Since AI-707, 54 of 61 inbox polls read one document. Webhooks: 86 of 108 deliveries read 1 document; pushes and merges read 11 to 173. One instance serves almost all the time.

**Change:**

- Reads are counted at the Firestore client (`countFirestoreReads` in `@andy/store`), not per listed store method, so transactions, the OAuth grants, the webhook's event log and connection, and every other store count. Reads with no request waiting (timers, work a request didn't wait on) are logged once a minute as `background reads`.
- MCP `dashboard` and the Dashboards routes keep their figures per project counter (all projects: the all-projects counter, per caller); the DORA report for a minute at most. A repeat call with nothing changed reads 1 or 2 documents (was 500 to 2,100). `reads.test.ts` fails past 10.
- `webhook-reads.test.ts` now wires the stores production has and fails when a delivery that changes nothing reads more than 2 documents.

**Next:** re-measure a day after this deploys: the background and transaction reads that were invisible now show in the log, by route. The first-load reads of every ticket (about a third) are the largest known item left.

**Dec 11, first day with every read counted (AI-797):** billed 357,867 reads in 24 hours (172,977 the day before; more builds and 40 deploys). The log now matches billing (0.96). Requests reading 300 or more documents were 70% of reads. 95 full reads of a project's tickets (about 780 each for AI): 66 were callers asking at once while another full read ran, each starting its own. They now share one.

**Dec 11, ticket lists (AI-813):** about 20 readers (run reports, deploy checks, next actions, night launches, plan checks) listed every ticket of a project straight from Firestore, about 780 for AI each time. Full lists (no filter, or only not archived) now come from the shared snapshot: one version read plus changes. Narrow lists (by stage, Up next, parent, milestone, attention) stay Firestore queries: dispatch and sweeps decide from them, so they never lag.

**Dec 11, What's next (AI-815):** the What's next card and MCP `next_actions` read about 1,280 documents a call, up to 2,822. The answer is now kept per caller on the all-projects counter, a minute at most, like the inbox (AI-707): a repeat read with nothing changed reads one document.

**Dec 11, dashboard stage moves (AI-816):** a first MCP `dashboard` call read 10.7k documents. For each changed ticket it read the ticket and its whole history (comments, task events, PR links) to keep only the stage moves. It now reads only the `stage_changed` events (WorkTracker `listStageChanges`, an equality filter on `kind`), so a history read costs one read per stage move.

**Dec 13, which collections (AI-875):** the alert came from deploy bursts: each new revision's first calls re-read whole projects (1,000 to 1,400 documents), and the log could not say which collections. Request, dispatch and background read lines of 100 or more documents now carry `collections`, their top 5 by reads.

**Dec 13, new instances start warm (AI-903, ADR-0302):** every deploy and every start from idle read every ticket of a project on its first call, so reads grew with deploys (four deploys in 20 minutes set off the alert). Each project's snapshot is now stored (`ticketSnapshots`), and a new instance loads it in about two reads, then reads only the tickets changed since.

**Dec 19, after each agent task (AI-949):** with the stored snapshot live, Dec 16 19:00 UTC still crossed 50k reads an hour. Each agent task report cost about 2,300 reads: Autopilot's flagged-ticket list read every ticket (the store filters attention in memory, and the snapshot skipped filtered lists), and the refine gate's daily question cap read every question the project ever had. Attention lists now come from the snapshot, and the cap reads only the ticket's open questions and the last day's questions (`QuestionFilter.createdSince`).

**Dec 19, 23:10 UTC burst (AI-949):** about 87k reads in 25 minutes as six PRs merged. Two Autopilot scans per finished task (now from the snapshot) and the refine dispatcher, which read each Up next ticket's questions and every run on it (~178 tickets, ~4 reads each, per dispatch). The dispatcher now reads the project's open questions once and only each ticket's refine runs (`RunStore.listForTicket` takes a step). Guard tests: `ticket-lists.test.ts` (attention list reads 0 when warm) and `refine-dispatch.test.ts`. Still open: page reads of runs, ticket costs and review verdicts.

**Dec 20, 01:17 UTC alert (AI-957):** 52.5k reads in the busiest hour with AI-949 live: 27 agent tasks, six deploys, pages open; no loop and no full ticket reads. Four readers fixed: the refine dispatcher's Up next list now comes from the ticket snapshot (23% of reads); review findings are read per PR (`ReviewFindingSource.forPull`, one read per reviewer) and saving a verdict counts instead of reading the project's 100, pruning a fifth below the cap (16%); Needs-you and PR waits read only build tasks (16%); ticket cost figures keep their records per instance and fetch only those changed since the last read (`TicketCostStore.listUpdatedSince`, whole list every 6 hours) (11%).

**Dec 20, alert raised to 200,000 an hour (AI-1039):** the 19:51 UTC alert (57k logged) came with AI-957 live: a busy hour, no loop. 14 days of reads cost about $0.70. The remaining driver, about 470 reads per dispatch after each ticket change, is AI-1040.
