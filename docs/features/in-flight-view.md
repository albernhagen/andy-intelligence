# In flight

Board → **In flight** (AI-902) shows everything moving in a project that isn't waiting on you, so you can see what is being built or fixed. Three lists:

| List             | Shows                                                                                                                                                                                                                       | Row links to                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Agent tasks      | Every agent task queued or running (build, fix, update from main, refine, verify, chats), with its step and elapsed time                                                                                                    | The task page; its PR when it has one     |
| Pull requests    | Each Ready-for-review ticket's open PR with one state: checks failed, a review finding, checks running, needs or is updating from main (conflicts included), fix running, draft, main red, waits for your merge, or merging | The PR on GitHub; the fix task; the inbox |
| Waiting to start | Ready tickets in the order auto-build takes them, each **Starts now**, **Next** or **Skipped** with why (blocked by, file overlap, Ready checklist, milestone, size), and one line on why nothing more starts (caps, quota) | The ticket                                |

A PR's state is what its merge check recorded (a build agent's PR) or `merge_pr`'s verdict judged on read (a session's PR, at most 10 per read, cached 2 minutes), the same words as the board card ([in-review-waits.md](in-review-waits.md)). While a fix or an update from main runs on the PR's ticket, the row says so and links that task. The queue is the dry run the digest's handover uses: nothing starts from this page.

**Count on the tab (AI-958):** while agent tasks run in the project, the In flight tab shows how many beside its label, on every Board view (Stages, Plan, List, In flight), so the board says work is being built without a click. It reads the running count the inbox's Now strip already gets (`GET /api/now`), at the slow pace and from the same cache. No count at zero, while loading or when the read fails; All projects shows none (In flight asks for a project).

**How it works:** one rule (`InFlightViewReader` in `packages/domain/src/in-flight-view.ts`) builds the lists from the project's runs, tickets and PR checks for the web and MCP, managed projects included. The page reads it every minute and when you come back to the tab; under All projects it asks for a project.

**How to use:** Board → In flight (`/p/<project>/board/in-flight`). MCP `list_in_flight` with a project key returns the same lists (`runs`, `prs`, `queue`, `idle`); `GET /api/projects/<project>/in-flight/view`.

When auto-build idles on the open-PR cap, the idle line splits what fills it: PRs waiting for your merge, PRs with failing checks (each linked), PRs with checks running, PRs held for another reason, and agent tasks running (`idleCap` in the view). The cap counts only agent PRs in Ready for review waiting for your merge, plus running tasks; failing, running or other held PRs don't fill it (ADR-0461). The daily digest keeps a count-only line.
