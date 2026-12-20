# 2026-12-20 — Spike: GitHub pull request artifacts (AI-969)

Andy asked whether GitHub's pull request artifacts (public preview since Dec 15, 2026) can replace the before-and-after screenshot table and its `screenshots` storage branch (ADR-0176, AI-611), and carry richer PR reports. Short answer: yes, with a link kept in the description while it is a preview.

## What they are

An Artifacts tab on a PR holding Markdown (`generic`) or HTML (`embedded_html`) documents, each optionally tied to a commit. REST: `PUT /repos/{o}/{r}/pulls/{n}/artifacts/{name}` creates or replaces by name; `GET` lists (default: the head commit's, else unassociated ones), `PATCH`/`DELETE` by number or own name. Every update keeps a version. CLI: `gh pr-artifact publish` (extension `github/gh-pr-artifact`).

## Tried on PR 868

- Personal repo: works. Published a Markdown and a static HTML artifact with this session's GitHub App user token (shown as `claude[bot]`); needs **Pull requests: write**, nothing else. Updated one with `commit_oid`, deleted another (204).
- Readable without a token on a public repo (GET list returned 200 unauthenticated), so an artifact is as public as the PR description.
- Not tested here: an HTML artifact with a script, the size limit, and image upload with the Actions job token. This session's network filter refuses scripts and bodies over about 3 MB, and a temporary probe workflow was not run. The first build ticket starts with that probe.

## Limits and auth (docs, Dec 20)

- Tokens: App installation tokens, App user tokens, fine-grained PATs; the extension says `GITHUB_TOKEN` works. The control plane App already has Pull requests: write.
- Images via `--attach`: up to 50 per publish, PNG/JPG/GIF/WebP/SVG ≤ 10 MB each, uploaded to GitHub's user-attachment storage (as in issue comments). In Actions this needs `contents: write` + `pull-requests: write`.
- No body size, artifact count or retention limit is documented; writes can be throttled (429).
- Preview is per user: only people who turned it on see the tab. Andy has.

## Recommendation

1. Move the screenshot report to an artifact tied to the PR's head commit: images go to GitHub's attachment storage, so the `screenshots` branch and the description table go away. The description keeps one line linking to the tab (other viewers, and checks that read the description, still work).
2. Then put full review output (adversarial and security review) in artifacts, keeping comments for findings on lines. Managed projects get it through the same workflows.
3. Later, if wanted: cost/run detail and task eval results as artifacts, and the web UI's PR view listing a PR's artifacts (web first).

The PR summary card, release note and required sections stay in the description: checks and the merge gate read them there.
