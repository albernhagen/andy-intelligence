import { CLAUDE_EXECUTOR_REF } from "@andy/github";
import {
  InMemoryNotifyFlushQueue,
  InMemoryNotifyLedger,
  InMemoryPushSender,
  InMemoryPushSubscriptionStore,
  InMemoryQuotaStore,
  InMemoryWatchdogQueue,
  type Ticket,
} from "@andy/contracts";
import { EMAIL_BATCH_WINDOW_MS, EMAIL_DAILY_CAP } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import type { ActionsClaims } from "./github/token";
import { ResendNotifier } from "./notifier-email";
import type { EmailStatus } from "./notify";
import { startFakeEmailServer, type FakeEmailServer } from "./notify-test-server";

/**
 * AI-77 end to end in-process: a refine run's question flags the ticket, the real API and domain
 * queue it, the queue's flush call sends it through the Resend adapter to a fake server.
 */

const T0 = new Date("2026-11-10T12:00:00.000Z");
const verifyActions = async (jwt: string): Promise<ActionsClaims> =>
  JSON.parse(jwt) as ActionsClaims;

const output = (question: string) => ({
  summary: "**Ask**: a board",
  type: "feature",
  size: "S",
  sizeReason: "one screen",
  risk: "low",
  riskReason: "one screen",
  confidence: "high",
  confidenceReason: "the code answers it",
  productImpact: "low",
  productImpactReason: "no user notices it",
  architectureImpact: "low",
  architectureImpactReason: "inside one component",
  outOfScope: [],
  touches: [],
  body: "Andy can't see his tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  outcome: "ready",
  reason: null,
  children: [],
  gaps: [
    {
      question,
      assumption: `Assume ${question}`,
      context: `Context for ${question}`,
      options: [],
      recommendation: { answer: "yes", reason: "the simplest" },
      cost: "direction",
      confidence: "unsure",
      urgency: "normal",
    },
  ],
});

async function setup(
  server: FakeEmailServer | null,
  ledger = new InMemoryNotifyLedger(),
  quota?: InMemoryQuotaStore,
  push?: { sender: InMemoryPushSender; store: InMemoryPushSubscriptionStore },
) {
  let now = T0;
  const queue = new InMemoryNotifyFlushQueue();
  const watchdogQueue = new InMemoryWatchdogQueue();
  const t = githubApp(
    { verifyActionsToken: verifyActions },
    {
      watchdog: {
        queue: watchdogQueue,
        publicUrl: PUBLIC_URL,
        invokerEmail: "invoker@p.iam.gserviceaccount.com",
        verifyInvokerToken: async (jwt) => {
          if (jwt !== "invoker") throw new Error("not the invoker");
        },
      },
      email: server
        ? {
            notifier: new ResendNotifier({
              apiKey: "re_test",
              from: "from@x.test",
              to: "to@x.test",
              baseUrl: server.baseUrl,
            }),
            ledger,
            flushQueue: queue,
            appUrl: PUBLIC_URL,
            now: () => now,
          }
        : undefined,
      ...(quota ? { quota } : {}),
      ...(push ? { push: { ...push, publicKey: "pk", appUrl: PUBLIC_URL, now: () => now } } : {}),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const base = `/api/projects/${project.id}`;
  await t.call(base, { method: "PATCH", body: JSON.stringify({ dailyQuestionCap: 50 }) });

  const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;
  const post = (path: string, body: unknown = {}) =>
    t.call(path, { method: "POST", body: JSON.stringify(body) });

  /** A ticket that a refine run's question flags as Needs-you. */
  async function flagged(title: string, question: string): Promise<Ticket> {
    const ticket = await json<Ticket>(post(`${base}/tickets`, { title, upNext: true }));
    // AI-1082: entering Up next queues the project's dispatch tick; the queue delivers it.
    for (const check of watchdogQueue.takeDue(new Date(Date.now() + 60_000))) {
      if (check.kind !== "dispatch") continue;
      await t.app.request(`/projects/${check.projectId}/dispatch`, {
        method: "POST",
        headers: { authorization: "Bearer invoker" },
      });
    }
    const runs = await json<{ id: string; step: string; executor: { externalId: string } }[]>(
      t.call(`${base}/tickets/${ticket.id}/runs`),
    );
    const run = runs.find((r) => r.step === "refine")!;
    const claims = {
      repository: REPO,
      workflow_ref: `${REPO}/.github/workflows/agent-run.yml@refs/heads/main`,
      job_workflow_ref: CLAUDE_EXECUTOR_REF,
      run_id: run.executor.externalId,
    } satisfies ActionsClaims;
    const res = await t.call(
      `/runs/${run.id}/report`,
      {
        method: "POST",
        body: JSON.stringify({
          status: "succeeded",
          summary: "{}",
          tokensIn: 1,
          tokensOut: 1,
          costUsd: 0,
          output: output(question),
        }),
      },
      JSON.stringify(claims),
    );
    expect(res.status).toBe(200);
    const after = await json<Ticket>(t.call(`${base}/tickets/${ticket.id}`));
    expect(after.needsAttention).toBe(true);
    return after;
  }

  /** The queue's call at the window's end. */
  const flush = () => t.call("/notify/email/flush", { method: "POST" }, "invoker");
  const endWindow = () => (now = new Date(now.getTime() + EMAIL_BATCH_WINDOW_MS));

  const setNow = (d: Date) => (now = d);
  return { ...t, base, json, post, flagged, flush, endWindow, setNow, queue };
}

describe("notify flow (AI-77)", () => {
  let server: FakeEmailServer;
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    server = await startFakeEmailServer();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
  });

  it("GivenARefineQuestion_WhenTheWindowEnds_ThenExactlyOneEmailWithTheQuestionKeyTitleAndLink", async () => {
    const t = await setup(server);
    const ticket = await t.flagged("Board", "Which board?");
    // The window's flush; the daily digest's next run (AI-558) shares the queue.
    expect(t.queue.scheduled).toContain(
      new Date(T0.getTime() + EMAIL_BATCH_WINDOW_MS).toISOString(),
    );
    // AI-901: a call mid-window (a blocker sweep's tick) is answered, not retried: the window's
    // own flush is queued. One a little before the window's end is retried.
    expect((await t.flush()).status).toBe(200);
    t.setNow(new Date(T0.getTime() + EMAIL_BATCH_WINDOW_MS - 30_000));
    expect((await t.flush()).status).toBe(503);
    t.setNow(T0);
    expect(server.requests).toHaveLength(0);

    t.endWindow();
    expect(await (await t.flush()).json()).toEqual({ outcome: "sent" });
    expect(server.requests).toHaveLength(1);
    const body = server.requests[0]!.body;
    expect(body).toMatchObject({
      from: "from@x.test",
      to: ["to@x.test"],
      subject: `andy-intelligence: ${ticket.key} needs you`,
    });
    expect(body.text).toContain(`${ticket.key}: Board`);
    expect(body.text).toContain("Question: Which board?");
    expect(body.text).toContain(`${PUBLIC_URL}/p/ai/t/${ticket.key}`);

    expect(await (await t.flush()).json()).toEqual({ outcome: "none" });
    expect(server.requests).toHaveLength(1);
  });

  // AI-901: a blocker that stops all work is emailed at the next sweep, not after a window.
  it("GivenQuotaAtPause_WhenTheQueueCalls_ThenOneBlockerEmailOnceAndTheNextSweepQueued", async () => {
    const quota = new InMemoryQuotaStore();
    const t = await setup(server, new InMemoryNotifyLedger(), quota);
    // AI-1497: quota blocks all work only where a project has builds on.
    await t.call(t.base, { method: "PATCH", body: JSON.stringify({ buildEnabled: true }) });
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 95,
        // The quota's clock is the app's, not the email's test clock.
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        source: "test",
        takenAt: new Date().toISOString(),
        confidence: "high",
      },
    ]);
    // The app queued the first sweep at the next quarter hour when it started.
    expect(t.queue.scheduled).toContain("2026-11-10T12:15:00.000Z");
    const res = await t.flush();
    expect(await res.json()).toMatchObject({ critical: "sent" });
    const sent = server.requests.filter((r) =>
      String(r.body.subject).includes("blocking all work"),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.subject).toBe("andy-intelligence: 1 item is blocking all work");
    expect(sent[0]!.body.text).toContain("All: Agent work paused for quota");
    expect(sent[0]!.body.text).toContain(`${PUBLIC_URL}/all/inbox?item=quota_paused`);
    // Still paused: not emailed again.
    await t.flush();
    expect(
      server.requests.filter((r) => String(r.body.subject).includes("blocking all")),
    ).toHaveLength(1);
  });

  it("GivenThreeItemsWithinTheWindow_WhenItEnds_ThenOneEmailHoldsAllThree", async () => {
    const t = await setup(server);
    const keys = [];
    for (const n of [1, 2, 3]) keys.push((await t.flagged(`T${n}`, `Q${n}?`)).key);
    t.endWindow();
    await t.flush();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.body.subject).toBe("andy-intelligence: 3 items need you");
    for (const key of keys) expect(server.requests[0]!.body.text).toContain(key);
  });

  it("GivenTheDailyCap_WhenThe21stAnd22ndWindowsEnd_ThenOneMoreWaitingEmailThenNothing", async () => {
    const t = await setup(server);
    for (let n = 1; n <= EMAIL_DAILY_CAP + 2; n++) {
      await t.flagged(`T${n}`, `Q${n}?`);
      t.endWindow();
      await t.flush();
    }
    // The daily digest (AI-558) goes out once past 7 AM Denver and isn't counted against the cap.
    const batches = server.requests.filter((r) => !String(r.body.subject).endsWith("today"));
    expect(batches).toHaveLength(EMAIL_DAILY_CAP + 1);
    const last = batches.at(-1)!.body;
    expect(last.subject).toBe("andy-intelligence: more items need you");
    expect(last.text).toContain("no more email until tomorrow");
  });

  it("GivenTheProjectTurnedEmailOff_WhenATicketIsFlagged_ThenNothingIsSent", async () => {
    const t = await setup(server);
    await t.call(t.base, { method: "PATCH", body: JSON.stringify({ emailNotifications: false }) });
    await t.flagged("Board", "Which board?");
    t.endWindow();
    await t.flush();
    expect(server.requests).toHaveLength(0);
  });

  it("GivenATokenThatIsNotTheInvokers_WhenFlushIsCalled_ThenRefused", async () => {
    const t = await setup(server);
    expect((await t.call("/notify/email/flush", { method: "POST" }, "andy")).status).toBe(401);
  });

  it("GivenEmailIsConfigured_WhenATestIsSent_ThenOneEmailAndTheCountShows", async () => {
    const t = await setup(server);
    expect((await t.post("/api/notify/email/test")).status).toBe(200);
    expect(server.requests).toHaveLength(1);
    const status = await t.json<EmailStatus>(t.call("/api/notify/email"));
    expect(status).toEqual({
      configured: true,
      keyInvalid: false,
      sentToday: 1,
      dailyCap: 20,
      windowMinutes: 10,
      // AI-558: on at 7 AM Denver by default; T0 is 5 AM there, so today's is next.
      digest: {
        enabled: true,
        hour: 7,
        lastDay: null,
        lastOutcome: null,
        lastRunAt: null,
        failures: 0,
        timeZone: "America/Denver",
        nextAt: "2026-11-10T14:00:00.000Z",
      },
    });
  });

  it("GivenTheProviderRefusesTheTest_WhenSent_Then502WithTheReasonAndNothingCounted", async () => {
    const t = await setup(server);
    server.status = 403;
    const res = await t.post("/api/notify/email/test");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/^test email not sent: /);
    expect((await t.json<EmailStatus>(t.call("/api/notify/email"))).sentToday).toBe(0);
  });

  it("GivenNoKeyConfigured_WhenATicketIsFlagged_ThenNothingIsSentAndSettingsSayOff", async () => {
    const t = await setup(null);
    await t.flagged("Board", "Which board?");
    expect((await t.call("/notify/email/flush", { method: "POST" }, "invoker")).status).toBe(404);
    expect(server.requests).toHaveLength(0);
    const status = await t.json<EmailStatus>(t.call("/api/notify/email"));
    expect(status.configured).toBe(false);
    expect((await t.post("/api/notify/email/test")).status).toBe(409);
  });
});

describe("daily digest (AI-558)", () => {
  let server: FakeEmailServer;
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    server = await startFakeEmailServer();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await server.close();
  });

  const digests = (s: FakeEmailServer) =>
    s.requests.filter((r) => String(r.body.subject).endsWith("today"));

  it("GivenAQuestionWaits_WhenTheQueueCallsPastSevenDenver_ThenOneDigestLinkingTheTicket", async () => {
    const t = await setup(server);
    // The digest's next run is queued at start: 7 AM Denver on T0's day.
    expect(t.queue.scheduled).toContain("2026-11-10T14:00:00.000Z");
    const ticket = await t.flagged("Board", "Which board?");
    t.setNow(new Date("2026-11-10T14:00:00.000Z"));
    expect(await (await t.flush()).json()).toMatchObject({ digest: "sent" });
    expect(await (await t.flush()).json()).not.toHaveProperty("digest");
    const sent = digests(server);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.subject).toBe("andy-intelligence: 1 thing needs you today");
    // AI-1379: listed once, under Decide first, with its ask and its inbox row's link.
    expect(sent[0]!.body.text).toContain(
      `1. ${ticket.key}: Board\n  Question: Which board?\n  ${PUBLIC_URL}/all/inbox?item=${ticket.id}`,
    );
    expect(sent[0]!.body.text).not.toContain(`AI · ${ticket.key}: Board`);
    // Tomorrow's is queued.
    expect(t.queue.scheduled).toContain("2026-11-11T14:00:00.000Z");
  });

  it("GivenAFlagInTheWeek_WhenTheDigestSends_ThenOnlyMondaysCarriesTheWeeklyReport", async () => {
    // The flag's time is the tracker's clock: in the same week as the email's.
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const t = await setup(server);
    await t.flagged("Board", "Which board?");
    // Tuesday (T0's day), then the next Monday; both past 7 AM Denver.
    for (const at of ["2026-11-10T14:00:00.000Z", "2026-11-16T15:00:00.000Z"]) {
      t.setNow(new Date(at));
      expect(await (await t.flush()).json()).toMatchObject({ digest: "sent" });
    }
    const [tuesday, monday] = digests(server).map((r) => String(r.body.text));
    expect(tuesday).not.toContain("this week");
    expect(monday).toContain("1 Needs-you row this week");
  });

  it("GivenTheProviderFailsTheDigest_WhenTheQueueCalls_ThenARetryIsQueuedAndItSendsThen", async () => {
    const t = await setup(server);
    await t.flagged("Board", "Which board?");
    t.setNow(new Date("2026-11-10T14:00:00.000Z"));
    server.status = 500;
    const failed = await t.flush();
    expect(failed.status).toBe(200); // its own retry, not the queue's quick ones
    expect(await failed.json()).toMatchObject({ digest: "failed" });
    expect(t.queue.scheduled).toContain("2026-11-10T14:15:00.000Z");
    server.status = 200;
    // A quick repeat waits for the retry; the retry sends.
    expect(await (await t.flush()).json()).not.toHaveProperty("digest");
    t.setNow(new Date("2026-11-10T14:15:00.000Z"));
    expect(await (await t.flush()).json()).toMatchObject({ digest: "sent" });
  });

  it("GivenTheLedgerFailsTheDigestClaim_WhenTheQueueCalls_ThenTheBatchFlushStillRuns", async () => {
    let breakNext = false;
    class FlakyLedger extends InMemoryNotifyLedger {
      override update: InMemoryNotifyLedger["update"] = (fn) => {
        if (breakNext) {
          breakNext = false;
          return Promise.reject(new Error("ledger down"));
        }
        return super.update(fn);
      };
    }
    const t = await setup(server, new FlakyLedger());
    t.setNow(new Date("2026-11-10T14:00:00.000Z"));
    breakNext = true;
    const res = await t.flush();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ digest: "failed" });
  });

  it("GivenNothingWaits_WhenDue_ThenNoDigest", async () => {
    const t = await setup(server);
    t.setNow(new Date("2026-11-10T15:00:00.000Z"));
    expect(await (await t.flush()).json()).toMatchObject({ digest: "nothing" });
    expect(server.requests).toHaveLength(0);
  });

  it("GivenTheOwnerChangesTheHour_WhenPatched_ThenStatusShowsTheNextSendAndItIsQueued", async () => {
    const t = await setup(server);
    const res = await t.call("/api/notify/email/digest", {
      method: "PATCH",
      body: JSON.stringify({ hour: 6 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ hour: 6, nextAt: "2026-11-10T13:00:00.000Z" });
    expect(t.queue.scheduled).toContain("2026-11-10T13:00:00.000Z");
    const bad = await t.call("/api/notify/email/digest", { method: "PATCH", body: "{}" });
    expect(bad.status).toBe(400);
  });

  it("GivenOff_WhenDue_ThenNothingSent", async () => {
    const t = await setup(server);
    await t.flagged("Board", "Which board?");
    await t.call("/api/notify/email/digest", {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    t.setNow(new Date("2026-11-10T15:00:00.000Z"));
    await t.flush();
    expect(digests(server)).toHaveLength(0);
  });

  it("GivenSendNow_WhenAQuestionWaits_ThenSentAtOnceWhateverTheHour", async () => {
    const t = await setup(server);
    expect(await t.json(t.post("/api/notify/email/digest/send"))).toEqual({
      sent: false,
      items: 0,
      reason: "nothing is waiting on you, so no digest was sent",
    });
    await t.flagged("Board", "Which board?");
    expect(await t.json(t.post("/api/notify/email/digest/send"))).toEqual({
      sent: true,
      items: 1,
      reason: null,
    });
    expect(digests(server)).toHaveLength(1);
  });

  // AI-1052: the real services feed the email's decisions: a blocker and a ticket row, linked.
  it("GivenQuotaPausedAndAQuestion_WhenSentNow_ThenDecideFirstListsTheBlockerAndTheTicket", async () => {
    const quota = new InMemoryQuotaStore();
    const t = await setup(server, new InMemoryNotifyLedger(), quota);
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 95,
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        source: "test",
        takenAt: new Date().toISOString(),
        confidence: "high",
      },
    ]);
    const ticket = await t.flagged("Board", "Which board?");
    // AI-1497: quota blocks all work only where a project has builds on.
    await t.call(t.base, { method: "PATCH", body: JSON.stringify({ buildEnabled: true }) });
    expect(await t.json(t.post("/api/notify/email/digest/send"))).toMatchObject({ sent: true });
    const text = String(digests(server)[0]!.body.text);
    const decide = text.slice(text.indexOf("Decide first"));
    expect(text).toContain("Decide first");
    expect(decide).toContain("Blocking all work: Quota: Agent work paused for quota");
    expect(decide).toContain(`${PUBLIC_URL}/all/inbox?item=quota_paused`);
    expect(decide).toContain(
      `${ticket.key}: Board\n  Question: Which board?\n  ${PUBLIC_URL}/all/inbox?item=${ticket.id}`,
    );
    // AI-1379: neither is listed again in its section.
    expect(text).not.toContain("Blocking all work (1)");
    expect(text).not.toContain(`AI · ${ticket.key}: Board`);
  });

  it("GivenEmailNotConfigured_WhenTheDigestIsChanged_Then409", async () => {
    const t = await setup(null);
    const res = await t.call("/api/notify/email/digest", {
      method: "PATCH",
      body: JSON.stringify({ hour: 6 }),
    });
    expect(res.status).toBe(409);
    expect((await t.post("/api/notify/email/digest/send")).status).toBe(409);
  });
});

describe("notify flow with push (AI-793)", () => {
  let server: FakeEmailServer;
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    server = await startFakeEmailServer();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await server.close();
  });

  it("GivenADeviceSubscribed_WhenARefineQuestionFlagsATicketAndTheWindowEnds_ThenOneCountPushOpensTheInboxAndNoEmail", async () => {
    const sender = new InMemoryPushSender();
    const store = new InMemoryPushSubscriptionStore();
    await store.save({
      uid: "uid-a",
      endpoint: "https://fcm.googleapis.com/send/1",
      keys: { p256dh: "p1", auth: "a1" },
      userAgent: "iPhone Safari",
      createdAt: T0.toISOString(),
      lastUsedAt: null,
    });
    const ledger = new InMemoryNotifyLedger();
    const t = await setup(server, ledger, undefined, { sender, store });
    await t.flagged("Board", "Which board?");
    // AI-1363: nothing until the grouping window ends; its check is queued on the flush path.
    expect(sender.sent).toHaveLength(0);
    expect(t.queue.scheduled.size).toBeGreaterThan(0);
    t.endWindow();
    expect((await t.flush()).status).toBe(200);
    expect(sender.sent).toHaveLength(1);
    const payload = sender.sent[0]!.message.payload;
    expect(JSON.parse(payload)).toMatchObject({
      notification: { title: "1 thing needs you", navigate: `${PUBLIC_URL}/all/inbox` },
    });
    expect(payload).not.toContain("Which board?");
    expect((await ledger.get())?.pending ?? []).toEqual([]);
  });

  it("GivenNoDevice_WhenATicketIsFlagged_ThenThePerItemEmailGoes", async () => {
    const sender = new InMemoryPushSender();
    const store = new InMemoryPushSubscriptionStore();
    const ledger = new InMemoryNotifyLedger();
    const t = await setup(server, ledger, undefined, { sender, store });
    await t.flagged("Board", "Which board?");
    expect(sender.sent).toHaveLength(0);
    expect((await ledger.get())?.pending).toHaveLength(1);
  });
});
