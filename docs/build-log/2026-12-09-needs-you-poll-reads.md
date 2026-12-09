# 2026-12-09: The inbox poll was most of the Firestore reads (AI-707)

**What:** Andy's Firestore alert (more than 20,000 document reads in an hour) kept firing. The read log (`read-meter`), joined to the request log because every line names route `/*` (AI-709), ranked 24 hours of 102,000 metered reads:

| Source                   | Share                       | Why                                                    |
| ------------------------ | --------------------------- | ------------------------------------------------------ |
| `GET /api/needs-you`     | 38% (43% in the alert hour) | The inbox polls it every 5 s, at 19 to 40 reads a call |
| `GET /api/roadmap`       | 14%                         | A 60 s poll, median 38 reads, up to 874 (AI-708)       |
| GitHub webhooks          | 12.5%                       | 2,249 deliveries, about 6 reads each (AI-710)          |
| MCP `dashboard`, `board` | 5%                          | 330 to 2,100 reads a call (AI-710)                     |

About 25 calls read every ticket of every project (about 1,450 documents): each instance does that hourly and after a deploy (AI-709). Firestore billed about 6,000 more reads in the alert hour than the log counted, so some stores are not metered (AI-710).

**Change (AI-707):** a counter for all projects (`projectVersions/_all`) moves with every project counter and after each web write that succeeds. `GET /api/needs-you` keeps its answer per caller for one counter value, a minute at most. An unchanged poll reads one document; `reads.test.ts` fails if it reads more. An hour on the inbox drops from 14,000 to 24,000 reads to about 2,000.

**Not changed:** the 5 s poll, the alert threshold, and what the inbox shows. Merge queue places and GitHub checks can lag up to a minute when nothing else changed (they were already cached for a minute).
