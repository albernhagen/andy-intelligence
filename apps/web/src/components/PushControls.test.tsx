import { InMemoryPushSender, InMemoryPushSubscriptionStore } from "@andy/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";
import { pushSupport, vapidKeyBytes } from "@/lib/push";
import { PushControls } from "./PushControls";

/** AI-792: Settings → Phone and email → Phone notifications, against the in-process API. */

const ENDPOINT = "https://web.push.apple.com/device-1";
const KEYS = {
  p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
  auth: "tBHItJI5svbpez7KI4CCXg",
};
const PUBLIC_KEY = "AQID";

/** A browser push subscription and service worker, enough for lib/push.ts. */
function fakeBrowser() {
  let current: {
    endpoint: string;
    options: { applicationServerKey: ArrayBuffer };
    unsubscribe: () => Promise<boolean>;
    toJSON: () => unknown;
  } | null = null;
  const make = (key: ArrayBuffer) => ({
    endpoint: ENDPOINT,
    options: { applicationServerKey: key },
    unsubscribe: async () => {
      current = null;
      return true;
    },
    toJSON: () => ({ endpoint: ENDPOINT, keys: KEYS }),
  });
  const pushManager = {
    getSubscription: async () => current,
    subscribe: async (o: { applicationServerKey: Uint8Array<ArrayBuffer> }) => {
      current = make(o.applicationServerKey.buffer);
      return current;
    },
  };
  const registration = { pushManager };
  vi.stubGlobal("Notification", {
    permission: "default",
    requestPermission: async () => "granted",
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => registration, ready: Promise.resolve(registration) },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

function open(configured: boolean) {
  const store = new InMemoryPushSubscriptionStore();
  const sender = new InMemoryPushSender();
  const h = renderApp("/", {
    ui: <PushControls support="ok" />,
    push: configured
      ? { store, sender, publicKey: PUBLIC_KEY, appUrl: "http://localhost" }
      : undefined,
  });
  return { h, store, sender };
}

describe("PushControls", () => {
  it("GivenPushIsConfigured_WhenAndyTurnsItOn_ThenThisDeviceIsOnAndATestPushWent", async () => {
    fakeBrowser();
    const { h, store, sender } = open(true);
    const section = await screen.findByRole("region", { name: "Phone notifications" });
    expect(await within(section).findByText("Off for this device.")).toBeTruthy();
    await h.user.click(within(section).getByRole("button", { name: "Turn on notifications" }));
    expect(await within(section).findByText("On for this device.")).toBeTruthy();
    expect((await store.listByUid("andy")).map((s) => s.endpoint)).toEqual([ENDPOINT]);
    expect(sender.sent).toHaveLength(1);

    await h.user.click(within(section).getByRole("button", { name: "Send test notification" }));
    expect(await within(section).findByText("Sent to 1 device.")).toBeTruthy();

    await h.user.click(within(section).getByRole("button", { name: "Turn off" }));
    expect(await within(section).findByText("Off for this device.")).toBeTruthy();
    expect(await store.listByUid("andy")).toEqual([]);
  });

  it("GivenPushIsNotConfigured_WhenOpened_ThenItSaysSoWithTheSetupSteps", async () => {
    fakeBrowser();
    open(false);
    const steps = await screen.findByRole("link", { name: "push setup steps" });
    expect(steps.getAttribute("href")).toMatch(/push-notifications\.md$/);
    expect(screen.queryByRole("button", { name: "Turn on notifications" })).toBeNull();
  });
});

describe("pushSupport", () => {
  const win = (
    ua: string,
    opts: { standalone?: boolean; permission?: NotificationPermission } = {},
  ) => ({
    navigator: { userAgent: ua, maxTouchPoints: 5, serviceWorker: {} } as unknown as Navigator,
    matchMedia: () => ({ matches: opts.standalone ?? false }),
    Notification: { permission: opts.permission ?? "default" },
    PushManager: {},
  });
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X)";

  it.each([
    ["iPhone Safari tab", win(IPHONE), "needs_install"],
    ["iPhone Home Screen app", win(IPHONE, { standalone: true }), "ok"],
    ["blocked", win(IPHONE, { standalone: true, permission: "denied" }), "denied"],
  ] as const)("Given %s_ThenIt is %s", (_, w, expected) => {
    expect(pushSupport(w)).toBe(expected);
  });

  it("GivenNoPushApi_ThenUnsupported", () => {
    const w = { ...win("Mozilla/5.0 (X11; Linux)"), PushManager: undefined };
    expect(pushSupport(w)).toBe("unsupported");
  });
});

describe("vapidKeyBytes", () => {
  it("GivenBase64url_WhenDecoded_ThenTheBytes", () => {
    expect([...vapidKeyBytes("AQID")]).toEqual([1, 2, 3]);
    expect([...vapidKeyBytes("-_8")]).toEqual([251, 255]);
  });
});
