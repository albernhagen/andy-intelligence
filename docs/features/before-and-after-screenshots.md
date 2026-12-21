# Before and after screenshots in UI PRs

A PR that changes how a screen looks shows each changed screen before and after (AI-353, ADR-0153). It informs and never fails a check. Detail: [screenshot-report.md](screenshot-report.md).

**How it works:** CI publishes the screens itself (AI-464, ADR-0176). The `ui-screenshots` job renders the PR and compares it with main's cached renders (AI-509), and the Screenshot report workflow publishes the screens that differ as the PR's "Before and after" pull request artifact, with one line between `<!-- before-after:start -->` and `<!-- before-after:end -->` in the description linking to it (AI-970, ADR-0391).

**How to use:** nothing to do: it runs on its own on every PR. Keep the two markers' section intact when you edit a PR description; text outside it is yours.
