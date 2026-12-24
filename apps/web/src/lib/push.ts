// Phone notifications in the browser (AI-792, ADR-0052): whether this device can get pushes,
// its current subscription, and turning it on or off. The service worker (public/sw.js) shows
// them. Turning on must start from a tap: iOS only asks for permission inside a user gesture.

/** What this device can do about push. */
export type PushSupport =
  /** Ready: permission is granted or can be asked. */
  | "ok"
  /** An iPhone or iPad in Safari, not the Home Screen app: push needs the installed app. */
  | "needs_install"
  /** The user blocked notifications for this app; only the phone's settings can undo it. */
  | "denied"
  /** No Push API (older browser, private window). */
  | "unsupported";

interface PushWindow {
  navigator: Navigator;
  matchMedia?: (query: string) => { matches: boolean };
  Notification?: { permission: NotificationPermission };
  PushManager?: unknown;
}

const isAppleMobile = (nav: Navigator) =>
  /iPhone|iPad|iPod/.test(nav.userAgent) ||
  // iPadOS reports itself as a Mac; touch tells them apart.
  (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);

const standalone = (win: PushWindow) =>
  win.matchMedia?.("(display-mode: standalone)").matches === true ||
  (win.navigator as Navigator & { standalone?: boolean }).standalone === true;

export function pushSupport(win: PushWindow = window): PushSupport {
  const hasApi = "serviceWorker" in win.navigator && win.PushManager !== undefined;
  if (isAppleMobile(win.navigator) && !standalone(win)) return "needs_install";
  if (!hasApi || !win.Notification) return "unsupported";
  if (win.Notification.permission === "denied") return "denied";
  return "ok";
}

/** A base64url VAPID key as the bytes `PushManager.subscribe` takes. */
export function vapidKeyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** What the subscribe API takes from `PushSubscription.toJSON()`. */
export interface DeviceSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

function asDevice(sub: PushSubscription): DeviceSubscription {
  const json = sub.toJSON();
  return {
    endpoint: sub.endpoint,
    keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
  };
}

/** This device's subscription, or null (none, or no service worker). */
export async function deviceSubscription(
  nav: Navigator = navigator,
): Promise<DeviceSubscription | null> {
  if (!("serviceWorker" in nav)) return null;
  const registration = await nav.serviceWorker.getRegistration("/");
  const sub = await registration?.pushManager.getSubscription();
  return sub ? asDevice(sub) : null;
}

/**
 * Subscribes this device with the API's public key once `asked` (the permission prompt) is
 * granted. Start the prompt in the tap's own handler (`Notification.requestPermission()`) and pass
 * its promise: iOS refuses a prompt that isn't. A subscription made with another key is replaced.
 */
export async function subscribeDevice(
  publicKey: string,
  asked: Promise<NotificationPermission>,
  nav: Navigator = navigator,
): Promise<DeviceSubscription> {
  const permission = await asked;
  if (permission !== "granted") {
    throw new Error(
      permission === "denied"
        ? "Notifications are blocked for this app. Allow them in the phone's Settings → Notifications, then try again."
        : "Notifications were not allowed.",
    );
  }
  const registration = await nav.serviceWorker.ready;
  const key = vapidKeyBytes(publicKey);
  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    const current = existing.options.applicationServerKey;
    const same =
      current !== null && current.byteLength === key.byteLength && sameBytes(current, key);
    if (same) return asDevice(existing);
    await existing.unsubscribe();
  }
  const sub = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: key,
  });
  return asDevice(sub);
}

function sameBytes(a: ArrayBuffer, b: Uint8Array): boolean {
  const left = new Uint8Array(a);
  return left.every((byte, i) => byte === b[i]);
}

/** Ends this device's subscription in the browser; returns its endpoint, or null if none. */
export async function unsubscribeDevice(nav: Navigator = navigator): Promise<string | null> {
  const registration = await nav.serviceWorker.getRegistration("/");
  const sub = await registration?.pushManager.getSubscription();
  if (!sub) return null;
  const endpoint = sub.endpoint;
  await sub.unsubscribe();
  return endpoint;
}
