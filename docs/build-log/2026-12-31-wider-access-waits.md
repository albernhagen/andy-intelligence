# 2026-12-31: Sign-in, token and sandbox changes wait for Andy only when access widens (AI-1506)

- The December 31 system review asked for four paths to become owner-merge files. That would have added about 77 merges a month, so Andy was asked again and chose this rule: he approves most PRs unread, and wants a reason when one needs him (ADR-0748).
- The security review now says whether a PR gives anyone more access, and why. The merge check reads that for `ACCESS_PATHS`.
- Build agents' PRs on those files used to wait every time. On Autopilot they now merge when the review says nobody gains access.
- `review-answer.mjs` checks an over-limit answer against the review schema and knew no booleans, so it would have thrown away every security answer. It does now.
- `scripts/executor-preview-check.mjs` used to be listed as a review step on the merge card, because "preview" contains "review". It is now listed with the build sandbox.
