# In-review cards say what they wait on

Each Ready-for-review card's PR marker says what its open PR waits on, most urgent first: checks failed, a review finding, checks running (or a sync), draft, a sync with main, main red, Andy's merge, or clean (merging on its own through the merge queue, as every clean PR does under `all-clean` (ADR-0223), or its session merges it). Facts that couldn't be read say so; nothing unread counts as clean (AI-549).

- A build agent's PR: what the merge gate recorded on its agent task; no GitHub read.
- A session's PR (the gate doesn't judge it): judged on read with MCP `merge_pr`'s verdict, without merging or spending its hourly cap; cached 2 minutes per PR, at most 10 per board read (the rest say "not judged" and the card keeps "open").
- Waiting for Andy's merge: the card shows **Needs you** and a **Merge PR #N in the inbox** button that opens its merge card (`/p/<project>/inbox?item=<PR URL>`); a session PR he must merge (a kept path) links the PR on GitHub.
- The ticket panel's status line ("Ready for review · PR #12 · checks running") and MCP `status` (`prWait`) use the same words. Read: `GET /api/projects/<project>/pr-waits`.

**How it works:** the API reads each open PR's wait from what the merge gate recorded on its agent task. A session's PR is judged on read with `merge_pr`'s verdict and cached for 2 minutes.

**How to use:** Board → Ready for review; or MCP `status` with a ticket key
