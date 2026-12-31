# 2026-12-31: A fix task runs again after its platform fix (AI-1449)

A fix task stopped by a platform limit waited on a "Fix platform" ticket, but nothing started it again when that ticket was Done: the docs said the next red check would, and a commit whose checks have finished gets none.

Now the fix task runs once more on the same commit when the platform fix is Done, inside the PR's cap. If the platform fails that one too, Andy is sent to the PR ([ADR-0725](../architecture/adr/0725-fix-task-runs-again-after-its-platform-fix.md)).

Also changed: one waiting ticket's error no longer stops the other tickets waiting on the same platform fix from starting again.
