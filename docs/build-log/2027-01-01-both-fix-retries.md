# 2027-01-01: a commit can get both fix task retries (AI-1547)

Andy allowed both: a PR whose fix task already ran again on a stronger model also gets the retry after `main` fixes the tests that stopped it (ADR-0780). A PR gets at most 3 CI fix tasks: 2 counted and 1 uncounted. Before, such a PR waited for Andy.
