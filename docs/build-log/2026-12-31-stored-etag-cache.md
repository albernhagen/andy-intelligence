# 2026-12-31: Stored ETag cache, measured before it is built (AI-1513)

- The ticket asks to store GitHub's ETags so a restart doesn't pay for full reads again, but only if that saves at least 10% of calls. The call log couldn't say, so this change adds the counts and stores nothing.
- Open doubt: a restart gets a new installation token, and GitHub's ETag may depend on the token. Users report this ([github/docs#34689](https://github.com/github/docs/issues/34689)); GitHub doesn't document it. The `oldToken` counts test it in production.
- Scope: the accepted answer was "Measure only, then decide", so AI-1513 is the counts alone. AI-1527 reads a busy day of them (runbook [`github-app.md`](../runbooks/github-app.md) §15), then builds the cache or drops it, against 10% of the calls that use quota.
