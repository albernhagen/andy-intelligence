# Reviews page

Where Andy sees the state of each project's architecture, security, design and product reviews (AI-584, epic AI-580). Reads the [system review record](system-review-record.md) (ADR-0218).

| Where                               | What                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Sidebar → **Reviews**, one project  | One card per review type: verdict, date and age, **Stale** past 14 days, open findings by severity, source link, findings |
| Sidebar → **Reviews**, All projects | A grid: projects × review types; each cell (verdict, age, stale, open count) links to that card                           |
| A type that never ran               | "No recurring review yet", how it recurs today and the action that starts one                                             |
| MCP `system_reviews`                | The same data; without `project`, every readable project                                                                  |
| MCP `decide_system_review_finding`  | The same decision as the page's buttons                                                                                   |

**Terms:** a _run_ is one stored review; _stale_ means never run or older than 14 days (`SYSTEM_REVIEW_STALE_DAYS`); _open_ means not yet ticketed or dismissed.

**Start actions today:** security opens the repo's `system-security-review.yml` workflow page (Run workflow); architecture and product open the roadmap, where a done milestone's page starts a milestone review; design has none until its weekly review exists (AI-589). The weekly architecture, design and product reviews (AI-588 to AI-590) add their own.

**How to use:** open a finding, press **Create ticket** (a ticket in Ideas with the finding in its body; its key links from the finding) or **Dismiss…** with a reason. A milestone review's finding is decided through that milestone review (the same as its page). A security finding is decided on its run, and the decision carries to the same risk id in the repo's next merged review. Managed projects get the page with no step.
