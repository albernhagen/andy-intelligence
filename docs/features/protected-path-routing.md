# Protected-path routing

Agent-doable work never lands on Andy (AI-1253). A build can edit every path but the executor profile's any-depth `Edit` denies (`platform/executor/profile.json`: `.github`'s own files and `.github/actions/`, `CODEOWNERS`, `platform/executor/`, `platform/actions/`, `infra/`, `.terraform-version`, `.mcp.json`, `.claude/`, `.git/`). The review scripts (`scripts/review-*.mjs`) left the list in AI-1115 (ADR-0612): a PR that changes one gets no Claude token, and Andy merges it. Workflows (`.github/workflows/`) left it in AI-1281 (ADR-0643): their PRs get no secrets, a build's push token gets workflows write only for that run, and when the App hasn't accepted that permission publish holds the workflow files and the PR's Needs-you line links the installation page. Owner-merge files (`KEPT_PATHS`, ADR-0124) and other protected paths (`PROTECTED_GLOBS`) build like any file: the build publishes them on a PR only Andy merges (ADR-0413), and the gate holds it in To merge. His part is that merge, nothing else.

- **Refine** never sets the worker or flags a ticket for its paths. When a ready ticket touches a denied path, refine's result notice says auto-build will skip it.
- **Auto-build** skips a Ready ticket whose `touches` name a denied path (`readySkip` returns `denied_paths`), with the reason in the next-up dry run (Board → In flight), the log, the ticket's status line ("Ready · Auto-build skips it: …") and a "Can't auto-build yet" badge on its board card. The ticket stays the agent's and unflagged; it builds once builds may edit those paths (AI-1113..1115 narrow the denies). Andy's own pick of the agent, on the ticket or its epic, builds it anyway.
- **Older flags:** tickets flagged "A step for you" by the old route (AI-832, AI-1035: worker `me`) still clear when Andy picks the agent (`isSessionRouteFlag`). If something else still stops the build, the worker answer carries `blocked` and a "Build still waits" comment is added.

**The 200-file publish cap:** refine can't count files from `touches`, so `refine.md` tells the agent to split a ticket over the cap, and `build.md` tells a build to stop and report a blocker before it plans more.

**How it works:** `BUILD_DENIED_GLOBS` and `deniedTouches` in `packages/domain/src/protected-route.ts`; a test keeps the list equal to the profile's denies, so a change to the profile must change it too. A broad touch glob such as `platform/**` is not expanded.

**How to use:** nothing to run.
