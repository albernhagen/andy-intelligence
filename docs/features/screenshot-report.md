# Screenshot report

Screenshots inform; they never fail a check (AI-464, ADR-0176). Each screen a PR changes or adds appears, before and after, in a "Before and after" pull request artifact on the PR's Artifacts tab (AI-970, ADR-0391). A pull request artifact is a GitHub preview: a Markdown or HTML document attached to a PR and tied to a commit. The PR description keeps one line between `<!-- before-after:start -->` and `<!-- before-after:end -->` linking to the tab, because only people who turned the preview on see it. The check itself fails only when a spec's assertion about behaviour fails. No images are stored in the repo or on any branch, and nobody runs a command: no Mac, no Docker.

- The artifact is replaced on every push, tied to the PR's head commit, and deleted with the link line when no screen differs.
- The images are inside the artifact's HTML (`data:` URLs), so nothing is pushed to the `screenshots` branch. That branch keeps only images linked from older PR descriptions.
- Not shown: screens a PR removes; PRs from forks.
- At most 60 screens per PR, and 20 MB of images per artifact: screens past that, by name, are left out and the artifact says how many.
- Main's own UI check runs start no report (AI-731): they only fill the render cache.
- A screen that won't hold still for two identical captures (an animation, a scroll still running) passes with a warning and is not listed (AI-594). Specs take screenshots with `toShowScreen` from `apps/web/e2e/screen-expect.ts`; lint refuses `toHaveScreenshot` there. `toShowScreen` first grows the viewport's height to fit the capture, so Chromium never resizes the window mid-capture (that once flipped the app to its phone layout and dropped Models' unsaved route: AI-612).

**How it works:** on every PR that can change the web app, the `ui-screenshots` CI check runs the PR in CI's Playwright image and compares each screen with main's cached render of the PR's base commit (AI-509); the PR never builds its base. Only that commit's renders count (AI-611): if main's run for it hasn't finished, there is no report and the run warns, since an older render would list main's later changes as the PR's. Main caches its renders even when its own check fails; a screen missing from those isn't shown as new. When the check finishes, the Screenshot report workflow (`scripts/screenshot-report.mjs`) checks the images, publishes the artifact with the job's own token (`PUT /repos/{o}/{r}/pulls/{n}/artifacts/before-and-after`) and writes the link line.

**Before it is relied on:** the artifact API's field names, inline images, the size limit and the job token's access were not checked from Actions when this was built. Andy runs [the probe](../runbooks/pr-artifact-probe.md) once and records the results.

**How to use:** turn on the pull request artifacts preview in GitHub's Feature preview, open the PR's Artifacts tab and read "Before and after"; an unexpected row is a visual change to fix or accept. To publish it again (say, after the description was overwritten): GitHub → Actions → Screenshot report → Run workflow on `main` with the PR number.
