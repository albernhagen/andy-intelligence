# Phone notifications

Push notifications on Andy's phone from the installed web app (AI-792, ADR-0052). Slice 1 turns push on for a device and sends a test.

**Needs-you pushes (AI-793):** when an agent or the system flags a ticket in any project, or an epic's draft waits, each subscribed device gets one push: ticket key, a fixed phrase (Question waiting, Plan waiting, PR waiting, Run failed, Needs you) and the project key (no agent text); a tap opens the ticket. Your own writes push nothing. Caps: 6 an hour, 30 a day, then one "More items need you" push to the inbox until the window ends. The per-item email goes when no device takes the push, or quiet hours or a turned-off category drop it; the daily digest stays (`packages/domain/src/push-notices.ts`).

**How it works:** Settings → Notifications asks the browser for permission, subscribes this device with the VAPID public key and stores it for the signed-in user (`POST /api/push/subscribe`), then sends a test push. The payload is Declarative Web Push (Safari shows it without the service worker); `sw.js` shows the same fields elsewhere. A device the push service reports gone (404/410) is deleted. Off until the VAPID keys are set: the section says so and links the runbook.

**How to use:** On iPhone, add the app to the Home Screen and open it from there; then Settings → Notifications → **Turn on notifications**, **Send test notification** (5 an hour), **Turn off**. Setup, rotation: runbook [`push-notifications.md`](../runbooks/push-notifications.md). Security: [`docs/security/push.md`](../security/push.md). No MCP tool: subscribing is a permission prompt on the device itself.
