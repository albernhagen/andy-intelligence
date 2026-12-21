# Tickets follow PRs

A project-repo PR naming a ticket (`AI-14` or its link) in its branch or first description line moves it from an open stage: opened into the default branch → Ready for review, merged → Done (or Verifying: [verifying-stage.md](verifying-stage.md)), closed unmerged → In progress + Needs-you; not fork PRs, drafts, epics

**How it works:** the API reads GitHub's pull request webhook events. It finds the ticket key in the branch or first description line and moves the ticket when the PR opens, merges or closes.

**How to use:** Key in the branch, or link first in the description ([runbook](../runbooks/mcp-connector.md) §4c)

**Missed events (AI-537):** if GitHub's merge or close delivery never arrives, the PR sweep catches up. Any webhook delivery from a project starts it, at most once an hour per project. It reads each Ready, In progress or Ready for review ticket whose latest PR link still says open, asks GitHub, and applies the same move as the webhook, with a "PR sweep" comment on the timeline. Caps: 40 link reads and 10 GitHub reads per run, rotating. A failed GitHub read changes nothing and is logged. Every project, managed ones too; nothing to turn on.

**Couldn't-merge flag clears on merge (AI-578):** when a PR merges into the default branch and its ticket's Needs-you flag is "Its PR couldn't merge" about that same PR (queue drop, refused auto-merge), the merge clears it in the same step as the move. Open questions stay the ask; a flag with another cause, or about another PR, stays. The PR sweep does the same.
