# 2026-12-09: Roadmap and config-change polls read one counter (AI-708)

**What:** after the inbox poll (AI-707), `GET /api/roadmap` was the next source of Firestore reads: 14% over 24 hours, polled every 60 s at a median 38 reads, up to 874. `GET /api/config-changes` read 10 a poll.

**Change:** both keep their answer per caller for one value of the all-projects counter, a minute at most, as the inbox does. Writes to milestones, milestone reviews, epic breakdowns and config changes now move that counter too. An unchanged poll reads one document; `reads.test.ts` fails if it reads more.

**Not changed:** the four waiting lists and `GET /api/projects` already read 2 to 4 documents a poll.
