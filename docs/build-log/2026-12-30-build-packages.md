# 2026-12-30: The platform adds a build's npm packages (AI-1437)

MEDI-523 and MEDI-516 stalled because a build couldn't add a package and waited for a PR by Andy. He wants no hand-made PRs. ADR-0707 brings back the trusted package job of ADR-0156 without its plan step: a stopped build starts again once with its packages, and only Andy merges the PR.

`scripts/executor-deps.mjs` was rewritten, not restored, because the build's checkout had no git history. It was run once against the real npm registry (`@playwright/test`, `maplibre-gl` and `zod` into a scratch pnpm workspace, then a frozen install); the workflow job itself first runs live on the next ticket that needs a package.

Found on the way: the build sandbox lets Bash write a nested `package.json` and new files at the top of `node_modules`. The root `package.json`, the lockfile and `node_modules/.bin` are read-only as documented.
