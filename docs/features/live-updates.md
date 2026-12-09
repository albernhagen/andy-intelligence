# Live updates

Refresh every 5 s in use or with a task in flight, 60 s idle, none when hidden; a banner shows delays (ADR-0091)

**How to use:** Automatic

**New version (AI-705):** an open tab reads `/health` (the deployed Cloud Run revision) every 5 minutes and on focus. When it differs from the one the tab first read, a banner says a new version is live, with Reload, so a tab opened before a deploy doesn't keep showing the old app. A failed read never prompts. Any new revision counts, including one from an infra-only change.
