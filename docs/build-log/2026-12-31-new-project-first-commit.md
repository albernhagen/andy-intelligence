# 2026-12-31: A new project's first commit passes its own lint (AI-1467)

- Andy's guided deploy trial stopped at its first step: the platform's `eslint.preset.js` is over the function limits a new project turns on, so the first commit's lint failed. This repo hid it in `eslint-suppressions.json`.
- The starter's `eslint.config.js` now leaves that file out of the limits, and a test lints everything a new project gets with the project's own config.
- Not done: splitting the long function instead. ESLint fails on a suppression that no longer matches, so an existing project that recorded the finding would get a failing platform update PR.
