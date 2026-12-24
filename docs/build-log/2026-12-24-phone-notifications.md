# 2026-12-24 — Phone notifications, slice 1 (AI-792)

AI-792 replaces AI-179 (VAPID key in Secret Manager; parked PR 249, closed) and AI-185 (subscribe API), so one PR is tested end to end on Andy's iPhone (Andy, Dec 24).

- Built: `GET /api/push`, `POST /api/push/subscribe`, `/unsubscribe`, `/test` (`apps/api/src/push.ts`); Settings → Email renamed Settings → Phone and email (`/settings/email` redirects) with a Phone notifications section; `sw.js` reads Declarative Web Push payloads; secret `vapid-private-key` and variable `vapid_public_key` in `infra/control-plane`.
- Choices from refine, taken as recommended: the test push is its own route, 5 an hour per user; the control lives on the email page (no new settings link), renamed "Phone and email" rather than "Notifications" because each project's settings already has a Notifications section and the settings nav needs one name per link.
- Next: AI-192: M7.13: Push notices (real notices through the sender), after Andy verifies the test push on the iPhone.
