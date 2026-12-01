# Screenshot refresh in CI

Re-renders a PR's stored UI screenshots in CI's Playwright image, commits the changed images to the PR branch and rewrites the before-and-after table in the PR description (AI-442, ADR-0176). No Docker or Mac needed. The commit is pushed with the control plane's GitHub App token, so the PR's checks run on it. Works for open PRs from a branch of this repo; a fork PR, a closed PR, or a branch that moved during the run gets nothing pushed, and the run says why. A failing screenshot spec (not an image diff) fails the run: fix the spec first.

**How to use:** GitHub → Actions → Screenshot refresh → Run workflow on `main`, with the PR number. Or: `gh api -X POST repos/albernhagen/andy-intelligence/actions/workflows/screenshot-refresh.yml/dispatches -f ref=main -f 'inputs[pr]=<number>'`. The run's summary says what it committed. Run it again after later pushes that change a screen.
