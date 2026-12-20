# 2026-12-19 — Platform problems get a fix action (AI-952)

Andy asked how to fix a platform problem in Needs-you: its only action was "Open the task log". Cause: automatic platform fixes (ADR-0237) covered failed cloud builds only, so platform failures on updates from main, fix and refine tasks, past the daily cap, on a fix ticket or on a local task were dead ends. Live case: AI-741's update from main, push refused (non-fast-forward).

AI-952 (ADR-0323): those steps file fixes automatically too, and any platform row left shows **Have the platform fix it** (MCP `fix_platform`), which files or reuses the fix with no cap and starts its build.
