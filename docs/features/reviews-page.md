# Reviews page

Where Andy sees the state of each project's architecture, security, design and product reviews (AI-584, epic AI-580). Since AI-775 it is Insights' **State** view (`/p/<project>/insights`, `/all/insights`); the old Reviews URLs redirect. Reads the [system review record](system-review-record.md) (ADR-0218).

| Where                                | What                                                                                                                                                                                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top of one project's page (AI-593)   | The [weekly summary](weekly-summary.md): health, headline, what changed, top 3 risks linked to their findings, next tickets; earlier weeks folded                                                                                        |
| Sidebar → **Insights**, one project  | One card per review type: verdict, date and age, **Stale** past 14 days, open findings by severity, source link, findings                                                                                                                |
| Sidebar → **Insights**, All projects | A grid: projects × review types; each cell (verdict, age, stale, open count) links to that card                                                                                                                                          |
| A skipped week (AI-1508)             | **No changes** on the card and in the grid, with the week and the reason on the card; the last review and its findings stay                                                                                                              |
| A type that never ran                | "No recurring review yet", how it recurs today and the action that starts one                                                                                                                                                            |
| A card's trends (AI-592)             | Last 12 weeks: open findings by severity, new vs closed per week, each week's verdict, mean age of open findings                                                                                                                         |
| Grid's **This week** column (AI-593) | Each project's latest summary health, linking to it                                                                                                                                                                                      |
| A grid cell's sparkline (AI-592)     | Open findings per week, last 12 weeks                                                                                                                                                                                                    |
| Below the cards (AI-770)             | **Earlier milestone-end reviews**, folded, with their open count: reviews stored before the weekly reviews took them over, one group per milestone; history only (no alerts, not in the summary), listed from the newest 100 stored runs |
| MCP `system_reviews`                 | The same data; without `project`, every readable project                                                                                                                                                                                 |
| MCP `decide_system_review_finding`   | The same decision as the page's buttons                                                                                                                                                                                                  |

**Terms:** a _run_ is one stored review; _stale_ means never run, or nothing recorded for 14 days (`SYSTEM_REVIEW_STALE_DAYS`), where a [skipped week](weekly-reviews.md) counts as recorded; _open_ means not yet ticketed or dismissed.

**Finished milestones (AI-770, ADR-0271):** no separate review; the next weekly architecture, design and product reviews name a milestone that finished since their last run, and their summary opens "Covers milestone …".

**Start actions today:** security opens the repo's `system-security-review.yml` workflow page (Run workflow) when it is stale or never ran. Architecture, design and product show **Run now** (AI-591) while their weekly switch is on and this week's run hasn't landed (a skipped week can still be run): it starts this week's review at once, past the weekly cap of 2 (Andy's press, not an automatic start); it is refused when the week's run already landed, one is running, or the project is paused. MCP `run_system_review` (`project`, `type`) does the same.

**How it works:** the web app reads the stored review runs from the system review record; trends and Needs-you rows are computed on read. A decision on a finding goes through the API, the same as MCP `decide_system_review_finding`.

While the project's Autopilot is on, a weekly review's high and critical findings are filed for you as tickets in Ideas (AI-943, [Autopilot](autopilot.md)): the finding shows as ticketed with its key, and Undo in Settings → Automation cancels the ticket and opens it again. Medium and low findings stay yours.

**How to use:** open a finding, press **Create ticket** (a ticket in Ideas with the finding in its body; its key links from the finding) or **Dismiss…** with a reason. Every finding is decided on its run, an earlier milestone-end review's included. A security finding is decided on its run, and the decision carries to the same risk id in the repo's next merged review. Managed projects get the page with no step.

**Trends (AI-592):** computed on read from the stored runs (`reviewTrend`, domain `system-review-trends.ts`; MCP `system_reviews` returns the same `trend` and `runCount`). Until a type has two runs the card says "Trends start after the second run." Weeks start Monday (UTC); the current week runs to now.

| Figure | Meaning                                                                                                                      |
| ------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Open   | What the newest run by the week's end left open; decisions made after that week still count as open for it                   |
| New    | Findings the week's runs reported that the run before didn't (security: same risk id; other types: same title)               |
| Closed | The week's drop in open findings once New is added: decided, or no longer reported                                           |
| Age    | Mean days since each open finding of the latest run was first reported, walked back through earlier runs by risk id or title |

## In Needs-you

A review type that needs Andy becomes one inbox row (AI-591), counted in the Needs-you number (`counts.reviews`), the daily digest email and MCP `list_needs_me` (`systemReviewAlerts`). Each row says why and what to do, offers Run now (security: its workflow page), links the failed task's log, and links its card here (`/p/<project>/reviews#review-<type>`, which redirects to Insights' State view with the hash, AI-775). It leaves on its own once the cause clears.

| Kind          | When                                                                                                                                                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stale         | The last good run is over 14 days old (twice the weekly interval). A type that never ran isn't flagged.                                             |
| Failed        | The newest weekly task of the type failed after the last stored run (its error quoted), or the newest security run read less than a coverage floor. |
| Open findings | High or critical findings open over 7 days, counted from the first of the consecutive runs that reported them (same risk id, or same title).        |

Not flagged: a type whose weekly switch is off, disabled, paused or repo-less projects, and stale or failed while a task of the type is running. A not-applicable or skipped week counts as a run for staleness, but findings come from the last run that did review. The rows are computed on read (no stored state), at most once a minute per instance; Run now and a finding's decision refresh them.
