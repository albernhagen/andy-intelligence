# 2026-12-10: Every Firestore read counted; repeat dashboard calls read one document (AI-710)

**Measured (Dec 8–9, 48 hours, before AI-708 deployed):** Firestore billed 1.3 to 4 times what the read log counted; in busy hours the log saw 55 to 60% of billed reads. 93% of billed reads were queries. Requests that read 300 or more documents (a first load of the inbox, roadmap or board, and MCP `status`, `dashboard` and `board`) were 59 of 12,688 log lines but 33% of metered reads, about 900 to 1,500 reads each. Most came from page loads on an instance that was already running; about half within two minutes of an instance start (opening the app wakes one). Since AI-707, 54 of 61 inbox polls read one document. Webhooks: 86 of 108 deliveries read 1 document; pushes and merges read 11 to 173. One instance serves almost all the time.

**Change:**

- Reads are counted at the Firestore client (`countFirestoreReads` in `@andy/store`), not per listed store method, so transactions, the OAuth grants, the webhook's event log and connection, and every other store count. Reads with no request waiting (timers, work a request didn't wait on) are logged once a minute as `background reads`.
- MCP `dashboard` and the Dashboards routes keep their figures per project counter (all projects: the all-projects counter, per caller); the DORA report for a minute at most. A repeat call with nothing changed reads 1 or 2 documents (was 500 to 2,100). `reads.test.ts` fails past 10.
- `webhook-reads.test.ts` now wires the stores production has and fails when a delivery that changes nothing reads more than 2 documents.

**Next:** re-measure a day after this deploys: the background and transaction reads that were invisible now show in the log, by route. The first-load reads of every ticket (about a third) are the largest known item left.

**Dec 11, first day with every read counted (AI-797):** billed 357,867 reads in 24 hours (172,977 the day before; more builds and 40 deploys). The log now matches billing (0.96). Requests reading 300 or more documents were 70% of reads. 95 full reads of a project's tickets (about 780 each for AI): 66 were callers asking at once while another full read ran, each starting its own. They now share one.

**Dec 11, ticket lists (AI-813):** about 50 readers (webhook sweeps, run reports, deploy checks, next actions, dispatch) listed tickets straight from Firestore, often every AI ticket. The tracker's `listTickets` now serves them from the shared snapshot: one version read plus changes. While the snapshot is cold, a filtered list stays a narrow query.
