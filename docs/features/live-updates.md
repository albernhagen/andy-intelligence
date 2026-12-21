# Live updates

Refresh every 5 s in use or with a task in flight, 60 s idle, none when hidden; a banner shows delays (ADR-0091)

**How it works:** the web app polls each live view from the API on a timer (`useLivePoll` in `apps/web/src/lib/live.ts`), faster while the view shows a run in flight. Polling stops while the tab is hidden and the banner shows when reads fall behind.

**How to use:** Automatic

**New version (AI-705):** an open tab reads `/health` (the deployed Cloud Run revision) every 5 minutes and on focus. When it differs from the one the tab first read, a banner says a new version is live, with Reload, so a tab opened before a deploy doesn't keep showing the old app. A failed read never prompts. Any new revision counts, including one from an infra-only change.

**Live signals (AI-841, ADR-0363):** every change to a project also moves `liveSignals/{project}`, a counter with the uids allowed to read it, which a signed-in browser may read from Firestore. Nothing listens yet (AI-840); polling is unchanged.
