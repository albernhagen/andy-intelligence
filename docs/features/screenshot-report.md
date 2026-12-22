# Screenshot report

Screenshots inform; they never fail a check (AI-464, ADR-0176). Each screen a PR changes or adds appears in a "Before and after" table on the PR's **Artifacts** tab, as a pull request artifact named `before-and-after` (AI-970, ADR-0398). The PR description holds one line pointing to it. The check itself fails only when a spec's assertion about behaviour fails. No images are stored in the repo's tree and nobody runs a command: no Mac, no Docker.

- The artifact is published again on every push, tied to the commit CI rendered, and deleted with its line when no screen differs. Images go to GitHub's attachment storage, like images pasted into a comment.
- Pull request artifacts are a GitHub preview: only people who turned the preview on see the Artifacts tab. Others see the description's line.
- Not shown: screens a PR removes; PRs from forks.
- Main's own UI check runs start no report (AI-731): they only fill the render cache.
- At most 25 screens per artifact (GitHub takes 50 images per publish, two per screen); past that, the first 25 by name and a note saying how many more.
- If GitHub refuses the publish (its preview storage sometimes answers 503), the run passes with a warning and the description's line says the screens could not be published, linking the run.
- A screen that won't hold still for two identical captures (an animation, a scroll still running) passes with a warning and has no row (AI-594). Specs take screenshots with `toShowScreen` from `apps/web/e2e/screen-expect.ts`; lint refuses `toHaveScreenshot` there. `toShowScreen` first grows the viewport's height to fit the capture, so Chromium never resizes the window mid-capture (that once flipped the app to its phone layout and dropped Models' unsaved route: AI-612).

**How it works:** on every PR that can change the web app, the `ui-screenshots` CI check runs the PR in CI's Playwright image and compares each screen with main's cached render of the PR's base commit (AI-509); the PR never builds its base. Only that commit's renders count (AI-611): if main's run for it hasn't finished, there is no report and the run warns, since an older render would list main's later changes as the PR's. Main caches its renders even when its own check fails; a screen missing from those isn't shown as new. When the check finishes, the Screenshot report workflow (on `main`'s code, running none of the PR's) installs GitHub's `gh pr-artifact` extension at a pinned version, checks its binary's SHA-256, and publishes the artifact with the job's own token. The artifact's number sits in a hidden comment on the description's line, so the next run can delete it.

**How to use:** open the PR's Artifacts tab (or the description's link) and read the table; an unexpected row is a visual change to fix or accept. To publish the report again (say, after the description was overwritten): GitHub → Actions → Screenshot report → Run workflow on `main` with the PR number.

**Before AI-970** the report pushed images to the `screenshots` branch and wrote the table in the description. Old PRs keep those tables; the branch is no longer written.
