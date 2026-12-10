# 2026-12-10: Updates from main pass tests in the build sandbox (AI-785)

**Cause:** every update-from-main task on this repo resolved its conflicts, then refused to push: 14 `scripts/` tests failed inside the build sandbox. The sandbox's git sets `safe.bareRepository=explicit`, which refuses a bare repository found from the working folder. The tests ran `git` with a throwaway bare "remote" as their working folder. CI's git allows that, so nothing caught it.

**Change:**

- The tests (`screenshot-report`, `coordinator/resync`, `context-budget`, local-runner fixtures) name bare repositories with `--git-dir`.
- `platform/actions/ci-check` sets `safe.bareRepository=explicit` on the runner before the checks, so a new test that relies on the folder fails `check` here and in managed projects (next baseline pin), not in an update from main.

The sandbox's setting is unchanged.
