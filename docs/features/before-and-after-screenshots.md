# Before and after screenshots in UI PRs

A PR that changes how a screen looks shows each changed screen before and after as a pull request artifact linked from its description (AI-353, ADR-0153; AI-970, ADR-0398). It informs and never fails a check. Detail: [screenshot-report.md](screenshot-report.md).

**How it works:** CI makes the table itself (AI-464, ADR-0176). The `ui-screenshots` job renders the PR and compares it with main's cached renders (AI-509), and the Screenshot report workflow publishes the screens that differ as the PR's `before-and-after` artifact (AI-970, ADR-0398). Between `<!-- before-after:start -->` and `<!-- before-after:end -->` the description holds one line linking it.

**How to use:** nothing to do: it runs on its own on every PR. Keep the two markers' section intact when you edit a PR description; text outside it is yours.
