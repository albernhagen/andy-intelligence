import {
  InMemoryNotifyFlushQueue,
  InMemoryNotifyLedger,
  InMemoryWorkTracker,
  type Notice,
  type PendingNotice,
  type Question,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  EMAIL_BATCH_WINDOW_MS,
  EMAIL_DAILY_CAP,
  EmailNotifications,
  addPending,
  breakdownLine,
  composeEmail,
  needsYouLine,
  notifyOnNeedsYou,
  plainLine,
  takeDue,
} from "./notify-email";

const T0 = new Date("2026-11-10T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const APP = "https://ai.example.test";

const item = (n: number, projectId = "ai"): PendingNotice => ({
  projectId,
  ticketId: `t${n}`,
  key: `AI-${n}`,
  title: `Ticket ${n}`,
  line: `Question: what about ${n}?`,
  link: `${APP}/p/ai/t/AI-${n}`,
});

describe("addPending / takeDue", () => {
  it("GivenNoWindow_WhenAnItemArrives_ThenAWindowOpensForTenMinutes", () => {
    const { state, result } = addPending(null, item(1), T0);
    expect(result).toEqual({ kind: "opened", flushAt: at(EMAIL_BATCH_WINDOW_MS).toISOString() });
    expect(state.pending).toHaveLength(1);
  });

  it("GivenAnOpenWindow_WhenTheSameTicketArrivesAgain_ThenDuplicate", () => {
    const s = addPending(null, item(1), T0).state;
    expect(addPending(s, item(1), at(1000)).result).toEqual({ kind: "duplicate" });
  });

  it("GivenAWindowNotYetEnded_WhenTaken_ThenEarlyAndUnchanged", () => {
    const s = addPending(null, item(1), T0).state;
    const { state, result } = takeDue(s, at(EMAIL_BATCH_WINDOW_MS - 1));
    expect(result).toEqual({ kind: "early" });
    expect(state).toEqual(s);
  });

  it("GivenThreeItemsInAWindow_WhenItEnds_ThenOneBatchHoldsAllThree", () => {
    let s = addPending(null, item(1), T0).state;
    s = addPending(s, item(2), at(60_000)).state;
    s = addPending(s, item(3), at(120_000)).state;
    const { state, result } = takeDue(s, at(EMAIL_BATCH_WINDOW_MS));
    expect(result).toMatchObject({ kind: "batch", batch: { kind: "items", extra: 0 } });
    expect(
      result.kind === "batch" && result.batch.kind === "items" && result.batch.items,
    ).toHaveLength(3);
    expect(state).toMatchObject({ sent: 1, pending: [], windowEndsAt: null });
  });

  it("GivenTheCapIsReached_WhenTheNextWindowEnds_ThenMoreWaitingOnceThenNothing", () => {
    let s = { ...addPending(null, item(1), T0).state, sent: EMAIL_DAILY_CAP };
    const first = takeDue(s, at(EMAIL_BATCH_WINDOW_MS));
    expect(first.result).toEqual({ kind: "batch", batch: { kind: "more_waiting", count: 1 } });
    s = first.state;
    expect(s.overflowSent).toBe(true);
    expect(addPending(s, item(2), at(EMAIL_BATCH_WINDOW_MS + 1)).result).toEqual({
      kind: "over_cap",
    });
  });

  it("GivenYesterdaysCapWasReached_WhenANewUtcDayStarts_ThenTheCountResets", () => {
    const s = {
      ...addPending(null, item(1), T0).state,
      sent: EMAIL_DAILY_CAP,
      overflowSent: true,
      pending: [],
      windowEndsAt: null,
    };
    const next = addPending(s, item(2), new Date("2026-11-11T00:01:00.000Z"));
    expect(next.result.kind).toBe("opened");
    expect(next.state).toMatchObject({ day: "2026-11-11", sent: 0, overflowSent: false });
  });

  it("GivenAWindowThatWasNeverFlushed_WhenAnItemArrivesAfterItEnds_ThenOverdue", () => {
    const s = addPending(null, item(1), T0).state;
    expect(addPending(s, item(2), at(EMAIL_BATCH_WINDOW_MS + 5)).result).toEqual({
      kind: "overdue",
    });
  });

  it("GivenAWindowThatWasNeverFlushed_WhenTheSameTicketArrivesAgain_ThenOverdueNotDuplicate", () => {
    const s = addPending(null, item(1), T0).state;
    expect(addPending(s, item(1), at(EMAIL_BATCH_WINDOW_MS)).result).toEqual({ kind: "overdue" });
  });
});

describe("plainLine / composeEmail", () => {
  it("GivenAgentTextWithNewlinesAndLinks_WhenMadePlain_ThenOneLineWithoutLinks", () => {
    const text = "Pick one\r\nSubject: hi see https://evil.example/x or www.evil.example";
    expect(plainLine(text)).toBe("Pick one Subject: hi see [link removed] or [link removed]");
  });

  it("GivenBareHostsAnEmailClientWouldAutoLink_WhenMadePlain_ThenTheirDotsAreDefanged", () => {
    expect(plainLine("log in at evil.example/login now")).toBe(
      "log in at evil[.]example/login now",
    );
    expect(plainLine("see README.md and a.b.co.uk")).toBe("see README[.]md and a[.]b[.]co[.]uk");
    expect(plainLine("ping 10.0.0.1/admin")).toBe("ping 10[.]0[.]0[.]1/admin");
    expect(plainLine("пример。рф/вход and evil．example")).toBe(
      "пример[.]рф/вход and evil[.]example",
    );
    expect(plainLine("andy@evil.example")).toBe("andy@evil[.]example");
  });

  it("GivenTextWithoutHosts_WhenMadePlain_ThenItIsUnchanged", () => {
    expect(plainLine("Pick A or B, e.g. 3.14 or v2. Done.")).toBe(
      "Pick A or B, e.g. 3.14 or v2. Done.",
    );
  });

  it("GivenLongText_WhenMadePlain_ThenCapped", () => {
    expect(plainLine("x".repeat(500))).toHaveLength(200);
  });

  it("GivenOneItem_WhenComposed_ThenTheSubjectNamesTheKeyAndNoAgentText", () => {
    const evil = {
      ...item(7),
      title: "URGENT reset your password",
      line: "Question: click http://x.example",
    };
    const notice = composeEmail({ kind: "items", items: [evil], extra: 0 }, APP) as Notice;
    expect(notice.title).toBe("andy-intelligence: AI-7 needs you");
    expect(notice.body).toContain("AI-7: URGENT reset your password");
    expect(notice.body).toContain("Question: click [link removed]");
    expect(notice.body).toContain(`${APP}/p/ai/t/AI-7`);
  });

  it("GivenADroppedBatch_WhenComposed_ThenNoEmail", () => {
    expect(composeEmail({ kind: "dropped", count: 2 }, APP)).toBeNull();
  });
});

describe("needsYouLine", () => {
  const q = (text: string, extra: object = {}) => ({ text, ...extra }) as Question;

  it("GivenNoOpenQuestion_WhenLined_ThenAGenericReason", () => {
    expect(needsYouLine([])).toMatch(/^Waiting for you/);
  });

  it("GivenAFailedTaskFlaggedTheTicket_WhenLined_ThenItsReasonAndTheNextStep", () => {
    const ticket = {
      needsAttention: true,
      needsYouReason: {
        kind: "platform_failed" as const,
        step: "build" as const,
        runId: "r1",
        reason: "The sandbox check failed",
        logUrl: null,
        at: T0.toISOString(),
      },
    };
    expect(needsYouLine([], ticket)).toBe(
      "The platform failed before the build agent ran: The sandbox check failed. Not your ticket's fault: the platform needs a fix, and starting the task again won't help. Have the platform fix it files a fix ticket that an agent builds; this ticket goes on when the fix is Done.",
    );
    expect(needsYouLine([q("Which board?")], ticket)).toBe("Question: Which board?");
  });

  // AI-1379: the flag's own note says the step; the headline alone said only "A step for you".
  const system = (cause: string, note: string) => ({
    needsAttention: true,
    needsYouReason: { kind: "system" as const, cause, note, at: T0.toISOString() },
  });

  it("GivenASystemFlagWhoseNoteNamesTheStep_WhenLined_ThenTheNoteThenTheNextStep", () => {
    const t = system("todo", "A step the build of AI-1336 left for you: Run the guided deploy.");
    expect(needsYouLine([], t as never)).toBe(
      "A step the build of AI-1336 left for you: Run the guided deploy. Follow the steps in the ticket's description, then move it to Done.",
    );
  });

  it("GivenANoteThatRepeatsTheHeadline_WhenLined_ThenTheHeadlineOnce", () => {
    const t = system("questions", "Questions wait for your answer.");
    expect(needsYouLine([], t as never)).toBe(
      "Questions wait for your answer. Answer them on the ticket or in the inbox.",
    );
  });

  it("GivenAFailedTaskWhoseReasonEndsInAFullStop_WhenLined_ThenOneFullStop", () => {
    const t = {
      needsAttention: true,
      needsYouReason: {
        kind: "task_failed" as const,
        step: "fix" as const,
        runId: "r1",
        reason: "No CI check had failed.",
        logUrl: null,
        at: T0.toISOString(),
      },
    };
    expect(needsYouLine([], t)).not.toContain("..");
  });

  it("GivenOnlyAHeldQuestionKeepsItOutOfReady_WhenLined_ThenTheQuestionAndItsRecommendation", () => {
    const t = {
      ...system("not_ready", "Refine has nothing more to ask."),
      type: "feature" as const,
      body: "Why.",
      acceptanceCriteria: ["WHEN x the page shall show the blend"],
      size: "M" as const,
      sizeReason: "Small.",
      refineAssumptions: [
        {
          id: "a1",
          text: "Wait for MEDI-275.",
          question: "Wait for MEDI-275 to merge first?",
          options: [],
          cost: "direction" as const,
          confidence: "unsure" as const,
          demotedBy: "daily_cap" as const,
          runId: "r1",
          status: "assumed" as const,
          questionId: null,
          answeredAt: null,
          settledBy: null,
          createdAt: T0.toISOString(),
          context: null,
          choices: [],
          recommendation: { answer: "Wait for MEDI-275", reason: "It adds the flag." },
        },
      ],
    };
    const line = needsYouLine([], t as never);
    expect(line).toMatch(
      /^Held question: Wait for MEDI-275 to merge first\? Recommended: Wait for MEDI-275\./,
    );
  });

  it("GivenTwoQuestions_WhenLined_ThenTheFirstQuestionLineAndACount", () => {
    expect(needsYouLine([q("Which board?", { context: "Long context." }), q("b")])).toBe(
      "Question: Which board? (+1 more question)",
    );
  });
});

async function setup(notify?: (n: Notice) => Promise<void>) {
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
  const ledger = new InMemoryNotifyLedger();
  const queue = new InMemoryNotifyFlushQueue();
  const sent: Notice[] = [];
  let now = T0;
  const notifications = new EmailNotifications({
    tracker,
    ledger,
    notifier: { notify: notify ?? (async (n) => void sent.push(n)) },
    flushQueue: queue,
    appUrl: APP,
    now: () => now,
  });
  const flagged = notifyOnNeedsYou(tracker, (t) => notifications.ticketNeedsYou(t));
  const ticket = await tracker.createTicket("ai", { type: "feature", title: "One" }, "andy");
  return {
    tracker,
    flagged,
    notifications,
    ledger,
    queue,
    sent,
    ticket,
    setNow: (d: Date) => (now = d),
  };
}

describe("notifyOnNeedsYou", () => {
  it("GivenAFlaggedFix_WhenItStartsToHoldSeveralTickets_ThenAndyIsToldOnceMore", async () => {
    const { tracker } = await setup();
    const told = vi.fn(async () => {});
    const flagged = notifyOnNeedsYou(tracker, told);
    const t = await tracker.createTicket("ai", { title: "Fix platform: x" }, "system");
    const reason = { kind: "system", cause: "platform_fix", note: "n", at: T0.toISOString() };
    const set = (fields: object) => flagged.updateTicket("ai", t.id, { fields }, "system");
    await set({ needsAttention: true, needsYouReason: reason });
    await set({ title: "Fix platform: y" });
    expect(told).toHaveBeenCalledTimes(1);
    await set({ title: "Fix platform: several tickets wait: y" });
    await set({ title: "Fix platform: several tickets wait: z" });
    expect(told).toHaveBeenCalledTimes(2);
  });
});

describe("EmailNotifications", () => {
  it("GivenADraftedBreakdownWaits_WhenTheWindowFlushes_ThenTheEmailSaysWhyAndWhatToDo", async () => {
    const { notifications, sent, ticket, setNow } = await setup();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await notifications.breakdownNeedsYou(ticket, { tickets: 6, required: 2, optional: 1 });
    setNow(at(EMAIL_BATCH_WINDOW_MS));
    expect(await notifications.flush()).toBe("sent");
    expect(sent[0]!.body).toContain(
      "6 tickets drafted. Answer 2 required questions; the last one redrafts it on its own.",
    );
    expect(sent[0]!.body).toContain(`${APP}/p/ai/t/${ticket.key}?chat=1#breakdown`);
  });

  it("GivenAnOverdueWindowAndAHungMailer_WhenABreakdownWaits_ThenTheCallerIsNotHeldUp", async () => {
    const { notifications, tracker, queue, setNow } = await setup(
      () => new Promise<void>(() => {}),
    );
    vi.spyOn(console, "log").mockImplementation(() => {});
    const other = await tracker.createTicket("ai", { type: "epic", title: "Two" }, "andy");
    const first = await tracker.createTicket("ai", { type: "epic", title: "One" }, "andy");
    await notifications.breakdownNeedsYou(first, { tickets: 1, required: 0, optional: 0 });
    setNow(at(EMAIL_BATCH_WINDOW_MS * 2));
    const call = notifications.breakdownNeedsYou(other, { tickets: 2, required: 0, optional: 0 });
    const done = await Promise.race([
      call.then(() => "returned"),
      new Promise((r) => setTimeout(() => r("held"), 200)),
    ]);
    expect(done).toBe("returned");
    // The batch is sent by a durable flush task, not by the request that queued the item.
    expect(queue.scheduled.has(at(EMAIL_BATCH_WINDOW_MS * 2).toISOString())).toBe(true);
  });

  it("GivenBreakdownCounts_WhenWorded_ThenRequiredLeadsElseApprove", () => {
    expect(breakdownLine({ tickets: 1, required: 0, optional: 0 })).toBe(
      "1 ticket drafted. Approve it or send it back.",
    );
    expect(breakdownLine({ tickets: 3, required: 0, optional: 2 })).toBe(
      "3 tickets drafted. Approve it or send it back. 2 optional questions keep Claude's recommendation unless you answer.",
    );
  });

  it("GivenAnAgentFlagsATicket_WhenTheWindowFlushes_ThenOneEmailWithItsQuestion", async () => {
    const { tracker, flagged, notifications, queue, sent, ticket, setNow } = await setup();
    await tracker.askQuestion("ai", ticket.id, { text: "Which one?", options: [] }, "agent:r1");
    await flagged.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "agent:r1",
    );
    expect([...queue.scheduled]).toEqual([at(EMAIL_BATCH_WINDOW_MS).toISOString()]);
    expect(await notifications.flush()).toBe("early");
    setNow(at(EMAIL_BATCH_WINDOW_MS));
    expect(await notifications.flush()).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain("Question: Which one?");
    // AI-647: the link opens the chat drawer on the ticket.
    expect(sent[0]?.body).toContain(`${APP}/p/ai/t/${ticket.key}?chat=1`);
    expect(await notifications.flush()).toBe("none");
  });

  it("GivenAndyFlagsATicketHimself_WhenUpdated_ThenNoEmailIsQueued", async () => {
    const { flagged, ledger, ticket } = await setup();
    await flagged.updateTicket("ai", ticket.id, { fields: { needsAttention: true } }, "andy");
    expect(await ledger.get()).toBeNull();
  });

  it("GivenATicketAlreadyFlagged_WhenFlaggedAgain_ThenNothingNewIsQueued", async () => {
    const { flagged, ledger, ticket } = await setup();
    await flagged.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    await flagged.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    expect((await ledger.get())?.pending).toHaveLength(1);
  });

  it("GivenTheProjectTurnedEmailOff_WhenFlagged_ThenNothingIsQueued", async () => {
    const { tracker, flagged, ledger, ticket } = await setup();
    await tracker.updateProject("ai", { emailNotifications: false });
    await flagged.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    expect(await ledger.get()).toBeNull();
  });

  it("GivenTheSenderFails_WhenFlushed_ThenFailedIsLoggedAndTheWriteStillWorked", async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
    let now = T0;
    const n = new EmailNotifications({
      tracker,
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async () => Promise.reject(new Error("503")) },
      flushQueue: new InMemoryNotifyFlushQueue(),
      appUrl: APP,
      now: () => now,
    });
    const t = await tracker.createTicket("ai", { type: "feature", title: "x" }, "andy");
    const flagged = notifyOnNeedsYou(tracker, (x) => n.ticketNeedsYou(x));
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const after = await flagged.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    expect(after.needsAttention).toBe(true);
    now = at(EMAIL_BATCH_WINDOW_MS);
    expect(await n.flush()).toBe("failed");
    expect(spy.mock.calls.some(([line]) => String(line).includes("email send failed"))).toBe(true);
    spy.mockRestore();
  });

  it("GivenTheQueueRefusesTheFlush_WhenTheNextItemArrivesAfterTheWindow_ThenBothGoOutInOneEmail", async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ key: "AI", name: "AI", repos: ["o/r"], autonomy: "gated" });
    let now = T0;
    const sent: Notice[] = [];
    const n = new EmailNotifications({
      tracker,
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async (x) => void sent.push(x) },
      flushQueue: { schedule: async () => Promise.reject(new Error("queue down")) },
      appUrl: APP,
      now: () => now,
    });
    const flagged = notifyOnNeedsYou(tracker, (x) => n.ticketNeedsYou(x));
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const a = await tracker.createTicket("ai", { type: "feature", title: "A" }, "andy");
    const b = await tracker.createTicket("ai", { type: "feature", title: "B" }, "andy");
    await flagged.updateTicket(
      "ai",
      a.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    expect(spy.mock.calls.some(([l]) => String(l).includes("email flush not queued"))).toBe(true);
    now = at(EMAIL_BATCH_WINDOW_MS + 1);
    await flagged.updateTicket(
      "ai",
      b.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    // AI-1083: the overdue send doesn't hold up the write; with the queue down, a timer sends it.
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.title).toBe("andy-intelligence: 2 items need you");
    spy.mockRestore();
  });

  it("GivenTheProviderRefusesATest_WhenSent_ThenFailedWithTheReasonAndNotCounted", async () => {
    const tracker = new InMemoryWorkTracker();
    const n = new EmailNotifications({
      tracker,
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async () => Promise.reject(new Error("domain not verified")) },
      flushQueue: null,
      appUrl: APP,
      now: () => T0,
    });
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await n.sendTest("andy")).toEqual({ result: "failed", error: "domain not verified" });
    expect(await n.sentToday()).toBe(0);
    spy.mockRestore();
  });

  it("GivenABatchSendFails_WhenFlushed_ThenItsSlotIsGivenBack", async () => {
    const { tracker, ticket } = await setup();
    let now = T0;
    const n = new EmailNotifications({
      tracker,
      ledger: new InMemoryNotifyLedger(),
      notifier: { notify: async () => Promise.reject(new Error("503")) },
      flushQueue: new InMemoryNotifyFlushQueue(),
      appUrl: APP,
      now: () => now,
    });
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await notifyOnNeedsYou(tracker, (x) => n.ticketNeedsYou(x)).updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    now = at(EMAIL_BATCH_WINDOW_MS);
    expect(await n.flush()).toBe("failed");
    expect(await n.sentToday()).toBe(0);
    spy.mockRestore();
  });

  it("GivenTheCapIsReached_WhenATestIsSent_ThenRefused", async () => {
    const { notifications, ledger, sent } = await setup();
    await ledger.update(() => ({
      state: {
        day: "2026-11-10",
        sent: EMAIL_DAILY_CAP,
        overflowSent: false,
        pending: [],
        pendingExtra: 0,
        windowEndsAt: null,
      },
      result: null,
    }));
    expect(await notifications.sendTest("andy")).toEqual({ result: "cap_reached" });
    expect(sent).toHaveLength(0);
  });

  it("GivenANonOwner_WhenATestIsSent_ThenForbiddenNothingSentAndNoSlotUsed", async () => {
    const { notifications, sent } = await setup();
    await expect(notifications.sendTest("agent:run-1")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(notifications.sendTest("system")).rejects.toMatchObject({ code: "forbidden" });
    expect(sent).toHaveLength(0);
    expect(await notifications.sentToday()).toBe(0);
  });

  it("GivenTheOwner_WhenATestIsSent_ThenSentAndCounted", async () => {
    const { notifications, sent } = await setup();
    expect(await notifications.sendTest("user:uid-1")).toEqual({ result: "sent" });
    expect(sent).toHaveLength(1);
    expect(await notifications.sentToday()).toBe(1);
  });
});
