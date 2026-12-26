import {
  InMemoryNotifyFlushQueue,
  InMemoryNotifyLedger,
  InMemoryPushSender,
  InMemoryPushSubscriptionStore,
  InMemoryWorkTracker,
  PushCategory,
  type EventActor,
  type Notice,
  type PushSubscription,
  type Question,
  type TicketChange,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmailNotifications, notifyOnNeedsYou } from "./notify-email";
import { PUSH_HOURLY_CAP, PUSH_OVERFLOW_PHRASE } from "./notify-push";
import { NeedsYouNotices, NeedsYouPushes, needsYouPushKind } from "./push-notices";

// 12:00 UTC: outside the default quiet hours (22:00 to 07:00 UTC).
const T0 = new Date("2026-11-10T12:00:00.000Z");
const APP = "https://ai.example.test";

const sub = (n: number, uid = "uid-a"): PushSubscription => ({
  uid,
  endpoint: `https://fcm.googleapis.com/send/${n}`,
  keys: { p256dh: `p256dh${n}`, auth: `auth${n}` },
  userAgent: "iPhone Safari",
  createdAt: T0.toISOString(),
  lastUsedAt: null,
});

const flag = (note: string): TicketChange => ({
  fields: {
    needsAttention: true,
    needsYouReason: {
      kind: "system",
      cause: "todo",
      note,
      at: "2026-01-01T00:00:00.000Z",
    },
  },
});

async function setup(opts: { devices?: number; status?: number; enabled?: boolean } = {}) {
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
  const store = new InMemoryPushSubscriptionStore();
  for (let n = 0; n < (opts.devices ?? 1); n++) await store.save(sub(n));
  const sender = new InMemoryPushSender(opts.status ?? 201, opts.enabled ?? true);
  let now = T0;
  const push = new NeedsYouPushes({ sender, store, appUrl: APP, now: () => now });
  const emails: Notice[] = [];
  const ledger = new InMemoryNotifyLedger();
  const email = new EmailNotifications({
    tracker,
    ledger,
    notifier: { notify: async (n) => void emails.push(n) },
    flushQueue: new InMemoryNotifyFlushQueue(),
    appUrl: APP,
    now: () => now,
  });
  const notices = new NeedsYouNotices(tracker, push, email);
  const flagged = notifyOnNeedsYou(tracker, (t) => notices.ticketNeedsYou(t));
  const newTicket = (title = "One") =>
    tracker.createTicket("ai", { type: "feature", title }, "andy");
  const flagAs = async (actor: EventActor, title = "One", note = "Test flag.") => {
    const t = await newTicket(title);
    await flagged.updateTicket("ai", t.id, flag(note), actor);
    return t;
  };
  /** Items waiting in the email window. */
  const queuedEmails = async () => (await ledger.get())?.pending.length ?? 0;
  return {
    tracker,
    store,
    sender,
    push,
    notices,
    flagAs,
    queuedEmails,
    setNow: (d: Date) => (now = d),
  };
}

const payloadOf = (s: { message: { payload: string } }) =>
  JSON.parse(s.message.payload) as {
    notification: { title: string; body: string; navigate: string };
  };

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("needsYouPushKind", () => {
  const q = { id: "q1" } as Question;
  it("GivenOpenQuestions_WhenKinded_ThenQuestionAsked", () => {
    expect(needsYouPushKind([q], { needsYouReason: null })).toBe("question_asked");
  });

  it("GivenAFailedTaskReason_WhenKinded_ThenRunFailed", () => {
    const needsYouReason = {
      kind: "task_failed",
      step: "build",
      runId: "r1",
      reason: "boom",
      logUrl: null,
      at: T0.toISOString(),
    } as const;
    expect(needsYouPushKind([], { needsYouReason })).toBe("run_failed");
  });

  it("GivenSystemCauses_WhenKinded_ThenTheirCategory", () => {
    const of = (cause: "merge_hold" | "deploy_failed" | "todo") =>
      needsYouPushKind([], {
        needsYouReason: { kind: "system", cause, note: "n", at: T0.toISOString() },
      });
    expect(of("merge_hold")).toBe("pr_waiting");
    expect(of("deploy_failed")).toBe("run_failed");
    expect(of("todo")).toBe("needs_you");
  });
});

describe("NeedsYouNotices", () => {
  it("GivenTwoDevices_WhenAnAgentFlagsATicket_ThenEachGetsAPushThatOpensItAndNoEmail", async () => {
    const { sender, store, flagAs, queuedEmails } = await setup({ devices: 2 });
    const t = await flagAs("agent:r1");
    expect(sender.sent).toHaveLength(2);
    const p = payloadOf(sender.sent[0]!);
    expect(p.notification).toMatchObject({
      title: `${t.key} · Needs you`,
      body: "Project AI",
      navigate: `${APP}/p/ai/t/${t.key}?chat=1`,
    });
    expect(await queuedEmails()).toBe(0);
    expect((await store.listAll()).every((s) => s.lastUsedAt === T0.toISOString())).toBe(true);
  });

  it("GivenAgentWrittenTitleAndNote_WhenPushed_ThenNeitherAppearsInThePush", async () => {
    const { sender, flagAs } = await setup();
    await flagAs("agent:r1", "SECRET TITLE https://evil.example", "SECRET NOTE");
    const raw = sender.sent[0]!.message.payload;
    expect(raw).not.toContain("SECRET");
    expect(raw).not.toContain("evil");
  });

  it("GivenAnOpenQuestion_WhenFlagged_ThenThePushSaysQuestionWaitingWithoutItsText", async () => {
    const { tracker, sender, notices } = await setup();
    const t = await tracker.createTicket("ai", { type: "feature", title: "One" }, "andy");
    await tracker.askQuestion("ai", t.id, { text: "SECRET QUESTION", options: [] }, "agent:r1");
    await notices.ticketNeedsYou(t);
    expect(payloadOf(sender.sent[0]!).notification.title).toBe(`${t.key} · Question waiting`);
    expect(sender.sent[0]!.message.payload).not.toContain("SECRET");
  });

  it("GivenTheOwnerFlagsATicket_WhenUpdated_ThenNoPushAndNoEmail", async () => {
    const { sender, flagAs, queuedEmails } = await setup();
    await flagAs("user:uid-a");
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(0);
  });

  it("GivenTheHourlyCapIsReached_WhenMoreAreFlagged_ThenOneMoreItemsPushThenNothingUntilTheNextHour", async () => {
    const { sender, flagAs, queuedEmails, setNow } = await setup();
    for (let n = 0; n < PUSH_HOURLY_CAP + 3; n++) await flagAs("agent:r1", `T${n}`);
    expect(sender.sent).toHaveLength(PUSH_HOURLY_CAP + 1);
    const overflow = payloadOf(sender.sent[PUSH_HOURLY_CAP]!).notification;
    expect(overflow).toMatchObject({ title: PUSH_OVERFLOW_PHRASE, navigate: `${APP}/all/inbox` });
    // Held by the cap with a device subscribed: still no per-item email.
    expect(await queuedEmails()).toBe(0);
    setNow(new Date("2026-11-10T13:00:00.000Z"));
    await flagAs("agent:r1", "Next hour");
    expect(sender.sent).toHaveLength(PUSH_HOURLY_CAP + 2);
  });

  it("GivenDefaultQuietHours_WhenFlagged_ThenNoPushButThePerItemEmailGoes", async () => {
    const { sender, flagAs, queuedEmails, setNow } = await setup();
    setNow(new Date("2026-11-10T23:00:00.000Z"));
    await flagAs("agent:r1");
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenOneUserInQuietHoursAndAnotherWhosePushFails_WhenFlagged_ThenThePerItemEmailGoes", async () => {
    const { store, flagAs, queuedEmails } = await setup({ status: 500 });
    await store.save(sub(9, "uid-b"));
    await store.putSettings({
      uid: "uid-a",
      quietHours: { start: "00:00", end: "23:59", timeZone: "UTC" },
      enabledCategories: [...PushCategory.options],
      updatedAt: T0.toISOString(),
    });
    await flagAs("agent:r1");
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenTheCategoryIsTurnedOff_WhenFlagged_ThenNoPushButThePerItemEmailGoes", async () => {
    const { sender, store, flagAs, queuedEmails } = await setup();
    await store.putSettings({
      uid: "uid-a",
      quietHours: null,
      enabledCategories: ["run_failed"],
      updatedAt: T0.toISOString(),
    });
    await flagAs("agent:r1");
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenAnEndedSubscription_WhenFlagged_ThenItIsDeletedTheEmailGoesAndTheWriteCompletes", async () => {
    const { tracker, store, flagAs, queuedEmails } = await setup({ status: 410 });
    const t = await flagAs("agent:r1");
    expect(await store.listAll()).toEqual([]);
    expect(await queuedEmails()).toBe(1);
    expect((await tracker.getTicket("ai", t.id))?.needsAttention).toBe(true);
  });

  it("GivenThePushServiceFails_WhenFlagged_ThenTheDeviceStaysAndTheEmailGoes", async () => {
    const { store, flagAs, queuedEmails } = await setup({ status: 500 });
    await flagAs("agent:r1");
    expect(await store.listAll()).toHaveLength(1);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenTheStoreThrows_WhenFlagged_ThenTheWriteCompletesAndTheEmailGoes", async () => {
    const { store, tracker, flagAs, queuedEmails } = await setup();
    vi.spyOn(store, "listAll").mockRejectedValue(new Error("down"));
    const t = await flagAs("agent:r1");
    expect((await tracker.getTicket("ai", t.id))?.needsAttention).toBe(true);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenNoDevice_WhenFlagged_ThenThePerItemEmailGoes", async () => {
    const { sender, flagAs, queuedEmails } = await setup({ devices: 0 });
    await flagAs("agent:r1");
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenPushIsNotConfigured_WhenFlagged_ThenThePerItemEmailGoes", async () => {
    const { flagAs, queuedEmails } = await setup({ enabled: false });
    await flagAs("agent:r1");
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenADraftedBreakdownWaits_WhenNoticed_ThenAPlanWaitingPushAndNoEmail", async () => {
    const { tracker, sender, notices, queuedEmails } = await setup();
    const epic = await tracker.createTicket("ai", { type: "feature", title: "Epic" }, "andy");
    await notices.breakdownNeedsYou(epic, { tickets: 3, required: 1, optional: 0 });
    expect(payloadOf(sender.sent[0]!).notification.title).toBe(`${epic.key} · Plan waiting`);
    expect(await queuedEmails()).toBe(0);
  });

  it("GivenATicketInAnotherProject_WhenFlagged_ThenItIsPushedWithThatProjectsKey", async () => {
    const { tracker, sender, notices } = await setup();
    await tracker.createProject({ key: "SHOP", name: "Shop", repos: ["o/s"], autonomy: "gated" });
    const t = await tracker.createTicket("shop", { type: "bug", title: "x" }, "andy");
    await notices.ticketNeedsYou(t);
    expect(payloadOf(sender.sent[0]!).notification).toMatchObject({
      title: `${t.key} · Needs you`,
      body: "Project SHOP",
    });
  });
});
