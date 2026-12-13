# 2026-12-10: Task eval cases (AI-702)

**What:** the five cases the task eval runs, in `platform/evals/tasks/`: builds AI-788, AI-679 and AI-787, refine AI-773 and fix AI-692. A test checks every file parses and the mix is 3 builds, 1 refine, 1 fix.

**Deviation:** the ticket asked for one MEDI build and one past failure. This thread doesn't touch MEDI (Andy, Dec 10), and no AI build that an agent failed was later fixed by hand in files an agent may edit today (AI-424 failed on owner-merge files that are still owner-merge at its commit, so a replay can't pass). A MEDI thread may swap MEDI-12 in for one build.

**Next:** AI-703: a model alias switch starts a run.
