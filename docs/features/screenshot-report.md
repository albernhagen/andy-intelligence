# Screenshot report

Screenshots inform; they never fail a check (AI-464, ADR-0176). On every PR that can change the web app, `ui-screenshots` renders the base and the PR in CI's Playwright image and compares them. Each screen that looks different, or is new, appears in a "Before and after" table in the PR description, written by the Screenshot report workflow when the check finishes. The check itself fails only when a spec's assertion about behaviour fails. No images are stored in the repo's tree and nobody runs a command: no Mac, no Docker.

- The table is rewritten on every push and removed when no screen differs. Rows are pinned to a commit on the `screenshots` branch.
- Not shown: screens a PR removes; PRs from forks; private repos.
- At most 60 screens per PR.

**How to use:** open the PR and read the table; an unexpected row is a visual change to fix or accept. To write the table again (say, after the description was overwritten): GitHub → Actions → Screenshot report → Run workflow on `main` with the PR number.
