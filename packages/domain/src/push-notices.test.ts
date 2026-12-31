import {
  InMemoryNotifyFlushQueue,
  InMemoryNotifyLedger,
  InMemoryPushSender,
  InMemoryPushSubscriptionStore,
  InMemoryWorkTracker,
  PushCategory,
  PUSH_GROUP_ITEMS_MAX,
  type EventActor,
  type Notice,
  type AutopilotAskReason,
  type NeedsYouReason,
  type PushSubscription,
  type Question,
  type TicketChange,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHECK_LINE } from "./hand-checks";
import { EmailNotifications, notifyOnNeedsYou } from "./notify-email";
import { PUSH_GROUP_WINDOW_MS, PUSH_HOURLY_CAP, PUSH_OVERFLOW_PHRASE } from "./notify-push";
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

const reasonOf = (
  cause: "todo" | "merge_hold" | "main_red_fix",
  note = "Test flag.",
): NeedsYouReason => ({
  kind: "system",
  cause,
  note,
  at: "2026-01-01T00:00:00.000Z",
});

const flag = (
  note: string,
  cause: "todo" | "merge_hold" | "main_red_fix" = "todo",
): TicketChange => ({
  fields: { needsAttention: true, needsYouReason: reasonOf(cause, note) },
});

/** Just past a grouping window opened at T0. */
const WINDOW_END = new Date(T0.getTime() + PUSH_GROUP_WINDOW_MS);

async function setup(
  opts: {
    devices?: number;
    status?: number;
    enabled?: boolean;
    autopilot?: (ticketId: string) => AutopilotAskReason | null;
  } = {},
) {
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
  const queue = new InMemoryNotifyFlushQueue();
  const notices = new NeedsYouNotices(tracker, push, email, {
    queue,
    now: () => now,
    ...(opts.autopilot ? { autopilotReason: async (t) => opts.autopilot!(t.id) } : {}),
  });
  const flagged = notifyOnNeedsYou(tracker, (t) => notices.ticketNeedsYou(t));
  const newTicket = (title = "One") =>
    tracker.createTicket("ai", { type: "feature", title }, "andy");
  const flagAs = async (
    actor: EventActor,
    title = "One",
    note = "Test flag.",
    cause: "todo" | "merge_hold" | "main_red_fix" = "todo",
  ) => {
    const t = await newTicket(title);
    await flagged.updateTicket("ai", t.id, flag(note, cause), actor);
    return (await tracker.getTicket("ai", t.id))!;
  };
  /** The grouping window ends: its tick runs the flush path. */
  const windowEnds = async (at = WINDOW_END) => {
    now = at;
    await notices.flushPushes();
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
    queue,
    windowEnds,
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
  it("GivenTwoFlagsInOneWindow_WhenItEnds_ThenEachDeviceGetsOneCountPushThatOpensTheInbox", async () => {
    const { sender, store, flagAs, queuedEmails, queue, windowEnds } = await setup({ devices: 2 });
    await flagAs("agent:r1", "One");
    await flagAs("agent:r2", "Two");
    expect(sender.sent).toHaveLength(0);
    expect([...queue.scheduled]).toEqual([WINDOW_END.toISOString()]);
    await windowEnds();
    expect(sender.sent).toHaveLength(2);
    expect(payloadOf(sender.sent[0]!).notification).toMatchObject({
      title: "2 things need you",
      body: "Open the inbox",
      navigate: `${APP}/all/inbox`,
    });
    expect(await queuedEmails()).toBe(0);
    expect((await store.listAll()).every((s) => s.lastUsedAt === WINDOW_END.toISOString())).toBe(
      true,
    );
  });

  it("GivenTheWindowWasTaken_WhenItsTickComesAgain_ThenNothingMoreIsPushed", async () => {
    const { sender, flagAs, windowEnds } = await setup();
    await flagAs("agent:r1");
    await windowEnds();
    await windowEnds();
    expect(sender.sent).toHaveLength(1);
    expect(payloadOf(sender.sent[0]!).notification.title).toBe("1 thing needs you");
  });

  it("GivenATickBeforeTheWindowEnds_WhenFlushed_ThenNothingIsPushedYet", async () => {
    const { sender, flagAs, windowEnds } = await setup();
    await flagAs("agent:r1");
    await windowEnds(new Date(T0.getTime() + 60_000));
    expect(sender.sent).toHaveLength(0);
    await windowEnds();
    expect(sender.sent).toHaveLength(1);
  });

  it("GivenAFullWindow_WhenAnotherItemIsFlagged_ThenItsPerItemEmailGoes", async () => {
    const { store, sender, flagAs, queuedEmails } = await setup();
    const items = Array.from({ length: PUSH_GROUP_ITEMS_MAX }, (_, n) => ({
      projectId: "ai",
      ticketId: `other-${n}`,
      item: "ticket" as const,
    }));
    await store.updateSendState("uid-a", (s) => ({
      state: {
        uid: "uid-a",
        hour: "2026-11-10T12",
        sentThisHour: 0,
        hourOverflowSent: false,
        day: "2026-11-10",
        sentToday: 0,
        dayOverflowSent: false,
        ...s,
        group: { endsAt: WINDOW_END.toISOString(), items },
      },
      result: null,
    }));
    await flagAs("agent:r1");
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenASettingsReadFault_WhenTheWindowEnds_ThenTheTakenItemsGetTheirEmail", async () => {
    const { store, sender, flagAs, queuedEmails, windowEnds } = await setup();
    await flagAs("agent:r1", "One");
    await flagAs("agent:r2", "Two");
    expect(await queuedEmails()).toBe(0);
    vi.spyOn(store, "getSettings").mockRejectedValue(new Error("store down"));
    await windowEnds();
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(2);
  });

  it("GivenAutopilotTakesTheFlagOnItsNextPass_WhenTheWindowEnds_ThenNoPushAndNoEmail", async () => {
    const { tracker, sender, notices, queuedEmails, windowEnds } = await setup({
      autopilot: () => "next_pass",
    });
    const t = await tracker.createTicket("ai", { type: "feature", title: "One" }, "andy");
    await tracker.updateTicket(
      "ai",
      t.id,
      { fields: { needsAttention: true, needsYouReason: reasonOf("todo") } },
      "agent:r1",
    );
    await notices.ticketNeedsYou((await tracker.getTicket("ai", t.id))!);
    await windowEnds();
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(0);
  });

  it("GivenAutopilotSettlesTheFlagBeforeTheWindowEnds_WhenItEnds_ThenNoPush", async () => {
    const { tracker, sender, flagAs, windowEnds } = await setup();
    const t = await flagAs("agent:r1");
    await tracker.updateTicket(
      "ai",
      t.id,
      { fields: { needsAttention: false, needsYouReason: null } },
      "system",
    );
    await windowEnds();
    expect(sender.sent).toHaveLength(0);
  });

  it("GivenAFlagAutopilotWontTake_WhenTheWindowEnds_ThenItCountsAndTheOneItTakesDoesNot", async () => {
    let taken = "";
    const { sender, flagAs, windowEnds } = await setup({
      autopilot: (id) => (id === taken ? "next_pass" : "waits_for_change"),
    });
    taken = (await flagAs("agent:r1", "Autopilot's")).id;
    await flagAs("agent:r1", "Andy's");
    await windowEnds();
    expect(payloadOf(sender.sent[0]!).notification.title).toBe("1 thing needs you");
  });

  it("GivenAReadyPrToMerge_WhenFlaggedAndTheWindowEnds_ThenNoPushAndNoPerItemEmail", async () => {
    const { sender, flagAs, queuedEmails, windowEnds } = await setup();
    await flagAs("agent:r1", "One", "Merge it.", "merge_hold");
    await windowEnds();
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(0);
  });

  it("GivenATicketThatBlocksAllWork_WhenFlaggedInQuietHours_ThenItPushesAtOnce", async () => {
    const { sender, flagAs, setNow, queuedEmails } = await setup();
    setNow(new Date("2026-11-10T23:00:00.000Z"));
    const t = await flagAs("agent:r1", "Fix main", "Main is red.", "main_red_fix");
    expect(sender.sent).toHaveLength(1);
    expect(payloadOf(sender.sent[0]!).notification).toMatchObject({
      title: `${t.key} · Blocking all work`,
      navigate: `${APP}/p/ai/t/${t.key}?chat=1`,
    });
    expect(await queuedEmails()).toBe(0);
  });

  it("GivenAgentWrittenTitleAndNote_WhenPushed_ThenNeitherAppearsInThePush", async () => {
    const { sender, flagAs, windowEnds } = await setup();
    await flagAs("agent:r1", "SECRET TITLE https://evil.example", "SECRET NOTE");
    await flagAs("agent:r1", "SECRET TITLE", "SECRET", "main_red_fix");
    await windowEnds();
    expect(sender.sent).toHaveLength(2);
    for (const s of sender.sent) {
      expect(s.message.payload).not.toContain("SECRET");
      expect(s.message.payload).not.toContain("evil");
    }
  });

  it("GivenTheOwnerFlagsATicket_WhenUpdated_ThenNoPushAndNoEmail", async () => {
    const { sender, flagAs, queuedEmails, windowEnds } = await setup();
    await flagAs("user:uid-a");
    await windowEnds();
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(0);
  });

  it("GivenTheHourIsFull_WhenAWindowEnds_ThenTheMoreItemsPushOpensTheInbox", async () => {
    const { sender, store, flagAs, windowEnds } = await setup();
    await store.updateSendState("uid-a", () => ({
      state: {
        uid: "uid-a",
        hour: WINDOW_END.toISOString().slice(0, 13),
        sentThisHour: PUSH_HOURLY_CAP,
        hourOverflowSent: false,
        day: WINDOW_END.toISOString().slice(0, 10),
        sentToday: PUSH_HOURLY_CAP,
        dayOverflowSent: false,
      },
      result: null,
    }));
    await flagAs("agent:r1");
    await windowEnds();
    expect(payloadOf(sender.sent[0]!).notification).toMatchObject({
      title: PUSH_OVERFLOW_PHRASE,
      navigate: `${APP}/all/inbox`,
    });
  });

  it("GivenDefaultQuietHours_WhenTheWindowEnds_ThenNoPushButThePerItemEmailGoes", async () => {
    const { sender, flagAs, queuedEmails, setNow, windowEnds } = await setup();
    setNow(new Date("2026-11-10T23:00:00.000Z"));
    await flagAs("agent:r1");
    await windowEnds(new Date("2026-11-10T23:10:00.000Z"));
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenOneUserInQuietHoursAndAnotherWhosePushFails_WhenTheWindowEnds_ThenThePerItemEmailGoes", async () => {
    const { store, flagAs, queuedEmails, windowEnds } = await setup({ status: 500 });
    await store.save(sub(9, "uid-b"));
    await store.putSettings({
      uid: "uid-a",
      quietHours: { start: "00:00", end: "23:59", timeZone: "UTC" },
      enabledCategories: [...PushCategory.options],
      updatedAt: T0.toISOString(),
    });
    await flagAs("agent:r1");
    await windowEnds();
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenTheCategoryIsTurnedOff_WhenTheWindowEnds_ThenNoPushButThePerItemEmailGoes", async () => {
    const { sender, store, flagAs, queuedEmails, windowEnds } = await setup();
    await store.putSettings({
      uid: "uid-a",
      quietHours: null,
      enabledCategories: ["run_failed"],
      updatedAt: T0.toISOString(),
    });
    await flagAs("agent:r1");
    await windowEnds();
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(1);
  });

  it("GivenAnEndedSubscription_WhenTheWindowEnds_ThenItIsDeletedAndTheEmailGoes", async () => {
    const { tracker, store, flagAs, queuedEmails, windowEnds } = await setup({ status: 410 });
    const t = await flagAs("agent:r1");
    await windowEnds();
    expect(await store.listAll()).toEqual([]);
    expect(await queuedEmails()).toBe(1);
    expect((await tracker.getTicket("ai", t.id))?.needsAttention).toBe(true);
  });

  it("GivenThePushServiceFails_WhenTheWindowEnds_ThenTheDeviceStaysAndTheEmailGoes", async () => {
    const { store, flagAs, queuedEmails, windowEnds } = await setup({ status: 500 });
    await flagAs("agent:r1");
    await windowEnds();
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

  it("GivenNoDevice_WhenFlagged_ThenThePerItemEmailGoesAtOnce", async () => {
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

  it("GivenABreakdownWithRequiredQuestions_WhenTheWindowEnds_ThenItCountsAndNoEmail", async () => {
    const { tracker, sender, notices, queuedEmails, windowEnds } = await setup();
    const epic = await tracker.createTicket("ai", { type: "feature", title: "Epic" }, "andy");
    await tracker.askQuestion("ai", epic.id, { text: "Which?", options: [] }, "agent:r1");
    await notices.breakdownNeedsYou(epic, { tickets: 3, required: 1, optional: 0 });
    await windowEnds();
    expect(payloadOf(sender.sent[0]!).notification.title).toBe("1 thing needs you");
    expect(await queuedEmails()).toBe(0);
  });

  it("GivenABreakdownThatOnlyWaitsForApproval_WhenNoticed_ThenNoPushAndNoPerItemEmail", async () => {
    const { tracker, sender, notices, queuedEmails, windowEnds } = await setup();
    const epic = await tracker.createTicket("ai", { type: "feature", title: "Epic" }, "andy");
    await notices.breakdownNeedsYou(epic, { tickets: 3, required: 0, optional: 1 });
    await windowEnds();
    expect(sender.sent).toHaveLength(0);
    expect(await queuedEmails()).toBe(0);
  });

  // AI-1511: a project's hand checks are one inbox row, so the push counts them once.
  describe("hand checks", () => {
    const setupChecks = async () => {
      const s = await setup();
      const handCheck = async (title: string) => {
        const t = await s.tracker.createTicket("ai", { title, body: CHECK_LINE }, "system");
        await s.tracker.updateTicket("ai", t.id, flag("Try it."), "system");
        const flagged = (await s.tracker.getTicket("ai", t.id))!;
        await s.notices.ticketNeedsYou(flagged);
        return flagged;
      };
      const title = () => payloadOf(s.sender.sent[0]!).notification.title;
      return { ...s, handCheck, title };
    };

    it("GivenThreeHandChecksAndAnotherFlag_WhenTheWindowEnds_ThenThePushCountsTheChecksOnce", async () => {
      const { flagAs, handCheck, windowEnds, title, queuedEmails } = await setupChecks();
      for (const name of ["One", "Two", "Three"]) await handCheck(name);
      await flagAs("agent:r1", "Decide this");
      await windowEnds();
      expect(title()).toBe("2 things need you");
      expect(await queuedEmails()).toBe(0);
    });

    it("GivenAHandCheckThatBlocksATicketInAnotherProject_WhenTheWindowEnds_ThenItCountsOnItsOwn", async () => {
      const { tracker, handCheck, windowEnds, title } = await setupChecks();
      await tracker.createProject({ key: "SHOP", name: "Shop", repos: ["o/s"] });
      const blocking = await handCheck("One");
      await handCheck("Two");
      await handCheck("Three");
      await tracker.createTicket("shop", { title: "Waits", blockedBy: [blocking.key] }, "andy");
      await windowEnds();
      expect(title()).toBe("2 things need you");
    });
  });

  it("GivenFlagsInTwoProjects_WhenTheWindowEnds_ThenOnePushCountsBoth", async () => {
    const { tracker, sender, notices, flagAs, windowEnds } = await setup();
    await tracker.createProject({ key: "SHOP", name: "Shop", repos: ["o/s"], autonomy: "gated" });
    const t = await tracker.createTicket("shop", { type: "bug", title: "x" }, "andy");
    await tracker.updateTicket("shop", t.id, flag("n"), "agent:r1");
    await notices.ticketNeedsYou((await tracker.getTicket("shop", t.id))!);
    await flagAs("agent:r1");
    await windowEnds();
    expect(sender.sent).toHaveLength(1);
    expect(payloadOf(sender.sent[0]!).notification.title).toBe("2 things need you");
  });
});
