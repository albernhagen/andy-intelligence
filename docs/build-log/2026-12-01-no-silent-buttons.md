# 2026-12-01: No silent buttons (AI-449)

**Why:** Andy clicked Draft tickets on a MEDI epic and saw nothing (AI-438: Draft tickets button gives visible feedback on every click fixed that one button). He approved a general guard the same day.

**What was built:**

- One query client for the app (`makeQueryClient`): a failed write the screen doesn't show becomes a toast. A bar along the top shows while any write is in flight.
- `apps/web/e2e/silent-buttons.spec.ts`: clicks every enabled button on all 23 screens with writes refused; a click that changes nothing fails the `ui-screenshots` job, naming the button. A self-test proves it goes red.

**What the first crawl found:** no silent button on `main`. Picked toggle options and picked list rows do nothing when picked again, which the check accepts; drag handles are in `ALLOWED`.

**Follow-up (AI-467):** the self-test ran on the live board, which can change by itself inside the wait, so its do-nothing button sometimes read as changed and failed PRs. It now runs on a page of its own.

**Limits:** desktop width only; buttons visible when a screen opens, not ones inside a closed menu or dialog.

**Cost:** about two and a half minutes more in the screenshot job (first CI run: the whole Playwright run took 4.5 minutes, the slowest screen 14 s of its 60 s cap). Playwright's whole-run cap went from 5 to 8 minutes; the job's own 10-minute cap is unchanged.
