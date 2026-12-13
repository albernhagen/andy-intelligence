# 2026-12-10: PRs no ticket owns get an owner (AI-730)

**Cause:** the Dec 10 process review (epic AI-723) found three PRs nobody watched: Dependabot's PR 640 (61 hours, review checks cancelled), Dependabot's PR 703 (red for 10 hours) and the App's security review PR 664 (48 hours). Fix tasks and updates from main act only on PRs a ticket owns, and Needs-you lists tickets. AI-715 had left ticket-less session PRs out for the same reason.

**Change (ADR-0253, `unowned-prs.ts`):**

- Hourly per project, each repo's open PRs are listed once. A non-draft, non-fork PR that names no ticket and is a bot's, the App's or a `claude/<name>` session's is unowned.
- A bot's PR red for over 2 hours gets one fix ticket, built from main (own cap: 3 per repo per 24 hours).
- A conflicting ticket-less session PR gets an owner ticket that takes the AI-715 update from main.
- Anything unowned open over a day: its owner ticket in Needs-you (`pr_unowned`), naming what it waits on, with Open PR. Merged: Done; closed: Cancelled.
- Check runs now carry `completedAt`, so "red for 2 hours" is measured from the failure.
