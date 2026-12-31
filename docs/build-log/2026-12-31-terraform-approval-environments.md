# 2026-12-31: The App creates the Terraform approval environments (AI-1483)

- Andy asked for it after making `plan-approval` by hand in two repos: "It shoudl be automatic in the future on setup though". Decision in ADR-0734.
- An environment that exists is never changed, even one GitHub made with no rules. Every difference goes on the repo's setup ticket in Needs-you.
- A repo owned by an organization gets no approver from the App; Andy picks one in the browser.
- The steps setup still leaves to Andy are listed in runbook `managed-project.md`. A test fails when one of his setup cards is missing there.
- Open: no real repo has shown yet that the App may set a required reviewer. The first platform files merge in a `cloud-run` project shows it.
