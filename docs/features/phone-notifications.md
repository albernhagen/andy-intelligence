# Phone notifications

Push notifications on Andy's phone from the installed web app (AI-792, ADR-0052). Slice 1 turns push on for a device and sends a test.

**Which items push (AI-1363):** only what stops work until Andy acts, in every project; your own writes push nothing.

- **Blocking all work** (a red main or failed deploy ticket, or a platform fix three or more tickets of one project wait on, AI-1460): at once, even in quiet hours: ticket key and "Blocking all work"; a tap opens the ticket.
- **Blocking all work, not a ticket** (a held repo, the quota pause, a project that stopped; AI-1368): the 15-minute blocker sweep pushes each new row once, in the same sweep that emails it, even in quiet hours and past the blocker email's daily cap. "Blocking all work" and the project key, or "Auto-build paused for quota" for the quota pause; a tap opens the row in the inbox. GitHub's API limit never pushes. A project with its email switch off pushes none of these either.
- **Other flags** (questions, failed runs, to-dos, an epic draft with required questions) wait 10 minutes. Then each is checked again and counts only if still flagged, not only a PR to merge, and not taken by Autopilot's next pass (Why you). One push, "3 things need you", opens the inbox; a project's hand checks count as one, as their inbox row does (AI-1511).
- **No push:** a ready PR to merge, a draft waiting for approval, results, review rows: the daily digest lists them.

Category toggles and quiet hours apply per counted item. Caps: 6 an hour, 30 a day, then one "More items need you" push. The per-item email goes when no device has push working, or nothing delivered a counted ticket. A window holds at most 50 items; one flagged past that gets its per-item email. The window's end is checked on the email flush path and the 15-minute blocker sweep (`packages/domain/src/push-notices.ts`).

**How it works:** Settings → Notifications asks the browser for permission, subscribes this device with the VAPID public key and stores it for the signed-in user (`POST /api/push/subscribe`), then sends a test push. The payload is Declarative Web Push (Safari shows it without the service worker); `sw.js` shows the same fields elsewhere. A device the push service reports gone (404/410) is deleted. Off until the VAPID keys are set: the section says so and links the runbook.

**How to use:** On iPhone, add the app to the Home Screen and open it from there; then Settings → Notifications → **Turn on notifications**, **Send test notification** (5 an hour), **Turn off**. Setup, rotation: runbook [`push-notifications.md`](../runbooks/push-notifications.md). Security: [`docs/security/push.md`](../security/push.md). No MCP tool: subscribing is a permission prompt on the device itself.
