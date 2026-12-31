# 2026-12-31: Sandboxed commands write only to the checkout and /agent (AI-1490)

- Cause: a public Claude Code fault, claude-code#113590. The credential scrub opens top-level folders in the Linux sandbox. The latest version, 2.1.358, still does it.
- Fix: the profile write-denies those folders, and the agent's scratch folder moved from `/tmp/agent` to `/agent` (ADR-0752).
- The question refine held (what gives if `/tmp` can't be blocked) needs no answer: nothing gives.
- Local test bed in a cloud session: Docker works there, and needs the session's proxy variables passed to `pnpm install`. Playwright's download host is blocked, so only CI proves the browser rows.
