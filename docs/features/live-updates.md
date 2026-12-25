# Live updates

Refresh when a project's change signal moves, polling every 60 s as a safety net; without a signal, every 5 s in use, 60 s idle; none when hidden; a banner shows delays (ADR-0091, ADR-0363)

**How it works:** views refetch through `useLivePoll` (`apps/web/src/lib/live.ts`). While the tab is visible it listens in Firestore to `liveSignals/{project}` (AI-842): the project in scope, or in All projects every signal listing the user. A moved version refetches the views on screen through the API; they then poll only every 60 s. If the listener fails, is refused, goes offline or gets no server reply within 5 s, the views refetch at once and poll as before (5 s in use or with a run in flight, 60 s idle) until the tab is next shown or the scope changes. Hidden: no listener, no polling. "Updates delayed" shows only when the API can't be reached. In a project, the header's Needs-you count sees other projects on the 60 s poll; a project with no signal yet polls.

`firebase/firestore` loads in its own chunk (`apps/web/src/lib/live-signals.ts`). e2e uses a fake source (`apps/web/e2e/live-signals.ts`), off unless a spec turns it on.

**How to use:** Automatic

**New version (AI-705):** an open tab reads `/health` (the deployed Cloud Run revision) every 5 minutes and on focus. When it differs from the one the tab first read, a banner says a new version is live, with Reload, so a tab opened before a deploy doesn't keep showing the old app. Any new revision counts, including an infra-only one. Coming back to the app (an installed phone app is resumed, not reopened) reloads it when a newer deploy is already known or the first check after the return finds one, unless a field holds text (then the banner asks); the page and `sw.js` are served `no-cache` and hashed `/assets` as immutable, so a reload always gets the new app (AI-1236).

**Live signals (AI-841, ADR-0363):** every project change moves `liveSignals/{project}`, a counter with the uids allowed to read it.
