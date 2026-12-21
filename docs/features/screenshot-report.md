# Screenshot report

Screenshots inform; they never fail a check (AI-464, ADR-0176). Each screen a PR changes or adds appears in a "Before and after" pull request artifact on the PR's Artifacts tab (AI-970, ADR-0370). The check itself fails only when a spec's assertion about behaviour fails. No images are stored in the repo or on any branch, and nobody runs a command: no Mac, no Docker.

- The artifact (`before-and-after`) holds a table of each changed screen, before and after; its images are attached to it (GitHub's attachment storage). It is tied to the PR's head commit and replaced on every push.
- The PR description keeps one line, between `<!-- before-after:start -->` and `<!-- before-after:end -->`, linking to the Artifacts tab. Pull request artifacts are a GitHub preview: only people who turned it on see the tab.
- A push with no changed screen deletes the artifact and the line.
- Not shown: screens a PR removes; PRs from forks.
- Main's own UI check runs start no report (AI-731): they only fill the render cache.
- At most 60 screens per PR are read. One artifact takes 50 images, so it shows the first screens by name that fit (25 changed screens, or up to 50 new ones) and says how many were left out.
- The report needs the `github/gh-pr-artifact` CLI extension in the job; until the action installs it, a run with changed screens fails with "gh pr-artifact is not installed" (ADR-0370).
- A screen that won't hold still for two identical captures (an animation, a scroll still running) passes with a warning and has no row (AI-594). Specs take screenshots with `toShowScreen` from `apps/web/e2e/screen-expect.ts`; lint refuses `toHaveScreenshot` there. `toShowScreen` first grows the viewport's height to fit the capture, so Chromium never resizes the window mid-capture (that once flipped the app to its phone layout and dropped Models' unsaved route: AI-612).

**How it works:** on every PR that can change the web app, the `ui-screenshots` CI check runs the PR in CI's Playwright image and compares each screen with main's cached render of the PR's base commit (AI-509); the PR never builds its base. Only that commit's renders count (AI-611): if main's run for it hasn't finished, there is no report and the run warns, since an older render would list main's later changes as the PR's. Main caches its renders even when its own check fails; a screen missing from those isn't shown as new. When the check finishes, the Screenshot report workflow publishes the artifact.

**How to use:** open the PR, follow the "Before and after" line to the Artifacts tab and read the table; an unexpected row is a visual change to fix or accept. To publish it again (say, after the description was overwritten): GitHub → Actions → Screenshot report → Run workflow on `main` with the PR number.
