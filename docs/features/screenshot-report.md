# Screenshot report

Screenshots inform; they never fail a check (AI-464, ADR-0176). Each screen a PR changes or adds appears in a "Before and after" table in the PR description. The check itself fails only when a spec's assertion about behaviour fails. No images are stored in the repo's tree and nobody runs a command: no Mac, no Docker.

- The table is rewritten on every push and removed when no screen differs. Rows are pinned to a commit on the `screenshots` branch.
- Not shown: screens a PR removes; PRs from forks; private repos.
- Main's own UI check runs start no report (AI-731): they only fill the render cache.
- At most 60 screens per PR.
- A screen that won't hold still for two identical captures (an animation, a scroll still running) passes with a warning and has no row (AI-594). Specs take screenshots with `toShowScreen` from `apps/web/e2e/screen-expect.ts`; lint refuses `toHaveScreenshot` there. `toShowScreen` first grows the viewport's height to fit the capture, so Chromium never resizes the window mid-capture (that once flipped the app to its phone layout and dropped Models' unsaved route: AI-612).

**How it works:** on every PR that can change the web app, the `ui-screenshots` CI check runs the PR in CI's Playwright image and compares each screen with main's cached render of the PR's base commit (AI-509); the PR never builds its base. Only that commit's renders count (AI-611): if main's run for it hasn't finished, there is no table and the run warns, since an older render would list main's later changes as the PR's. Main caches its renders even when its own check fails; a screen missing from those isn't shown as new. When the check finishes, the Screenshot report workflow writes the table.

**How to use:** open the PR and read the table; an unexpected row is a visual change to fix or accept. To write the table again (say, after the description was overwritten): GitHub → Actions → Screenshot report → Run workflow on `main` with the PR number.
