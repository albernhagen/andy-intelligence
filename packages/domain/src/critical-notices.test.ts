import { describe, expect, it, vi } from "vitest";
import {
  InMemoryPushSender,
  InMemoryPushSubscriptionStore,
  type CriticalBlocker,
  type EmailNotifyState,
  type Notice,
  type Stall,
  type Ticket,
  type WaitingMerge,
} from "@andy/contracts";
import { projectStalls } from "./critical-blockers";
import {
  CRITICAL_EMAIL_DAILY_CAP,
  CriticalNotices,
  composeCriticalEmail,
  criticalNotices,
  nextSweepAt,
  takeNewCritical,
  type CriticalNotice,
} from "./critical-notices";
import { PUSH_HOURLY_CAP, defaultPushSettings } from "./notify-push";
import { NeedsYouPushes } from "./push-notices";

const NOW = new Date("2026-12-13T16:02:00.000Z");
const APP = "https://app.example";
const notice = (id: string): CriticalNotice => ({
  id,
  project: "AI",
  title: `Blocker ${id}`,
  why: "It stops all work.",
  link: `${APP}/all/inbox?item=${id}`,
});

class Ledger {
  state: EmailNotifyState | null = null;
  get() {
    return Promise.resolve(this.state);
  }
  update<T>(change: (s: EmailNotifyState | null) => { state: EmailNotifyState; result: T }) {
    const { state, result } = change(this.state);
    this.state = state;
    return Promise.resolve(result);
  }
}

function sweeper(read: () => CriticalNotice[], fail = false) {
  const ledger = new Ledger();
  const sent: Notice[] = [];
  const queue = { schedule: vi.fn(() => Promise.resolve()) };
  const notifier = {
    notify: (n: Notice) =>
      fail ? Promise.reject(new Error("down")) : (sent.push(n), Promise.resolve()),
  };
  const sweep = new CriticalNotices({
    ledger,
    notifier,
    queue,
    appUrl: APP,
    read: () => Promise.resolve({ notices: read(), partial: false }),
    now: () => NOW,
  });
  return { ledger, sent, queue, sweep };
}

// AI-901: a new blocker is emailed at once, once while it lasts, under its own cap.
describe("critical notices", () => {
  it("GivenANewBlocker_WhenSwept_ThenOneEmailAndTheNextSweepQueued", async () => {
    const { sent, queue, sweep } = sweeper(() => [notice("a")]);
    expect(await sweep.sweep()).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toBe("andy-intelligence: 1 item is blocking all work");
    expect(sent[0]!.urgency).toBe("high");
    expect(sent[0]!.link).toBe(`${APP}/all/inbox?item=a`);
    expect(queue.schedule).toHaveBeenCalledWith("2026-12-13T16:15:00.000Z");
  });

  it("GivenTheSameBlockerStillOpen_WhenSweptAgain_ThenNoSecondEmail", async () => {
    let rows = [notice("a")];
    const { sent, sweep } = sweeper(() => rows);
    await sweep.sweep();
    expect(await sweep.sweep()).toBe("none");
    // A second blocker joins: only it is emailed.
    rows = [notice("a"), notice("b")];
    await sweep.sweep();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toContain("Blocker b");
    expect(sent[1]!.body).not.toContain("Blocker a");
  });

  it("GivenABlockerSettledAndBack_WhenSwept_ThenEmailedAgain", async () => {
    let rows = [notice("a")];
    const { sent, sweep } = sweeper(() => rows);
    await sweep.sweep();
    rows = [];
    await sweep.sweep();
    rows = [notice("a")];
    await sweep.sweep();
    expect(sent).toHaveLength(2);
  });

  it("GivenAReadThatFailedInPart_WhenARowSentBeforeIsMissing_ThenItIsNotEmailedAgainAfter", () => {
    const first = takeNewCritical(null, [notice("a")], NOW).state;
    // The holds read failed: "a" isn't in this read, but stays counted as sent.
    const flake = takeNewCritical(first, [], NOW, true);
    expect(flake.result.kind).toBe("none");
    expect(flake.state.critical?.open).toEqual(["a"]);
    expect(takeNewCritical(flake.state, [notice("a")], NOW).result.kind).toBe("none");
    // A full read without it forgets it: it was settled.
    expect(takeNewCritical(flake.state, [], NOW).state.critical?.open).toEqual([]);
  });

  it("GivenTheDailyCapUsed_WhenANewBlockerComes_ThenNotEmailed", () => {
    let state: EmailNotifyState | null = null;
    for (let i = 0; i < CRITICAL_EMAIL_DAILY_CAP; i++) {
      state = takeNewCritical(state, [notice(`n${i}`)], NOW).state;
    }
    const take = takeNewCritical(state, [notice("late")], NOW);
    expect(take.result).toEqual({ kind: "capped", count: 1, notices: [notice("late")] });
    // The next UTC day starts a new count.
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    expect(takeNewCritical(state, [notice("late")], tomorrow).result.kind).toBe("send");
  });

  it("GivenTheSendFails_WhenSwept_ThenTheNextSweepTriesAgain", async () => {
    const { ledger, sweep } = sweeper(() => [notice("a")], true);
    expect(await sweep.sweep()).toBe("failed");
    expect(ledger.state?.critical?.open).toEqual([]);
    expect(ledger.state?.critical?.sent).toBe(0);
  });

  it("GivenAgentText_WhenComposed_ThenTheSubjectHoldsNoneAndTheBodyIsPlain", () => {
    const email = composeCriticalEmail(
      [{ ...notice("a"), title: "Fix main: see evil.example/login\nBcc: x" }, notice("b")],
      APP,
    );
    expect(email.title).toBe("andy-intelligence: 2 items are blocking all work");
    expect(email.body).toContain("evil[.]example/login");
    expect(email.body).not.toMatch(/\nBcc:/);
    expect(email.link).toBe(`${APP}/all/inbox`);
  });

  it("GivenEveryHaltingRow_WhenListed_ThenBlockersMergesAndTicketsWithEmailOn", () => {
    const fixTicket = {
      id: "t1",
      projectId: "ai",
      key: "AI-9",
      title: "Fix deploy: deploy failed",
      stage: "ready",
      rank: "1",
      archived: false,
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "deploy_fix", note: "", at: "x" },
    } as Ticket;
    const plain = { ...fixTicket, id: "t2", key: "AI-10", title: "Other", needsYouReason: null };
    const muted = { ...fixTicket, id: "t3", projectId: "quiet", key: "Q-1" };
    const merge = {
      projectId: "ai",
      ticketKey: "AI-8",
      ticketTitle: "Fix main: ci is red",
      prNumber: 7,
      prUrl: "https://github.com/acme/app/pull/7",
    } as WaitingMerge;
    const rows = criticalNotices({
      inbox: { tickets: [fixTicket, plain, muted], questions: [] },
      merges: [
        merge,
        { ...merge, ticketTitle: "Add a page", prUrl: "https://github.com/a/b/pull/8" },
      ],
      blockers: [
        {
          id: "quota_paused",
          cause: "quota_paused",
          projectId: null,
          title: "Agent work paused for quota",
          why: "No agent task starts.",
          detail: null,
          href: "/all/inbox?item=quota_paused",
          linkLabel: "Open it",
          since: null,
        },
        // AI-917: clears itself within the hour: shown in Needs-you, never emailed.
        {
          id: "github_limited",
          cause: "github_limited",
          projectId: null,
          title: "GitHub's API limit is used up",
          why: "Every GitHub call fails.",
          detail: null,
          href: "https://docs.github.com/en/rest",
          linkLabel: "Read",
          since: null,
        },
      ],
      projects: [
        { id: "ai", key: "AI" },
        { id: "quiet", key: "Q", emailNotifications: false },
      ],
      appUrl: APP,
    });
    expect(rows.map((r) => [r.id, r.project])).toEqual([
      ["quota_paused", "All"],
      ["https://github.com/acme/app/pull/7", "AI"],
      ["t1", "AI"],
    ]);
    expect(rows[2]!.link).toBe(`${APP}/p/ai/t/AI-9`);
  });

  it("GivenATime_WhenTheNextSweepIsQueued_ThenOnTheNextQuarterHour", () => {
    expect(nextSweepAt(new Date("2026-12-13T16:15:00.000Z"))).toBe("2026-12-13T16:30:00.000Z");
  });

  it("GivenATickDeliveredEarly_WhenTheNextSweepIsQueued_ThenTheBoundaryAfterItsOwn", () => {
    expect(nextSweepAt(new Date("2026-12-13T16:14:55.000Z"))).toBe("2026-12-13T16:30:00.000Z");
  });

  it("GivenMoreOpenBlockersThanRemembered_WhenSweptTwice_ThenNoneEmailedAgain", () => {
    const many = Array.from({ length: 51 }, (_, i) => notice(`n${i}`));
    const first = takeNewCritical(null, many, NOW);
    expect(first.result.kind).toBe("send");
    expect(takeNewCritical(first.state, many, NOW).result.kind).toBe("none");
  });
});

// AI-1066: a project stalled row is emailed once per stall, however its facts change.
describe("project stalled email", () => {
  const stall = (ticketId: string, key: string): Stall => ({
    projectId: "ai",
    ticketId,
    ticketKey: key,
    stage: "ready_for_review",
    prNumber: 7,
    idleSince: "2026-12-13T08:00:00.000Z",
    firstSeenAt: "2026-12-13T10:00:00.000Z",
    lastSeenAt: "2026-12-13T15:00:00.000Z",
    blocked: [],
    open: true,
    closedAt: null,
    action: null,
    ladder: {
      stallSince: "2026-12-13T10:00:00.000Z",
      rungs: (["update_from_main", "fix", "fresh_build", "release_lease"] as const).map((step) => ({
        step,
        outcome: "skipped" as const,
        note: "n",
        at: "2026-12-13T14:00:00.000Z",
      })),
    },
  });
  const notices = (stalls: Stall[]) =>
    criticalNotices({
      inbox: { questions: [], tickets: [] },
      merges: [],
      blockers: projectStalls(stalls),
      projects: [{ id: "ai", key: "AI" }],
      appUrl: APP,
    });

  it("GivenAProjectStall_WhenSweptAgainWithMoreStalledTickets_ThenOneEmailOnly", async () => {
    let stalls = [stall("t1", "AI-1")];
    const { sent, sweep } = sweeper(() => notices(stalls));
    expect(await sweep.sweep()).toBe("sent");
    stalls = [stall("t1", "AI-1"), stall("t2", "AI-2")];
    expect(await sweep.sweep()).toBe("none");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("AI: Project stalled");
    expect(sent[0]!.link).toBe(`${APP}/all/inbox?item=project_stalled%3Aai`);
  });
});

// AI-1368: blocker rows that are not tickets push at once from the sweep, beside the email.
describe("blocker sweep push", () => {
  const blocker = (
    over: Partial<CriticalBlocker> & Pick<CriticalBlocker, "id" | "cause">,
  ): CriticalBlocker => ({
    projectId: "ai",
    title: "Main is red: acme/secret-repo",
    why: "Every merge is held.",
    detail: "Failing: ci. AI-7 waits to merge.",
    href: "https://github.com/acme/secret-repo/actions",
    linkLabel: "Open checks",
    since: null,
    ...over,
  });
  const red = blocker({ id: "main_red:acme/secret-repo", cause: "main_red" });
  const quota = blocker({ id: "quota_paused", cause: "quota_paused", projectId: null });
  const stalled = blocker({ id: "project_stalled:ai", cause: "project_stalled" });
  const limited = blocker({ id: "github_limited", cause: "github_limited", projectId: null });

  async function setup(
    opts: { at?: Date; status?: number; failEmail?: boolean; enabled?: boolean } = {},
  ) {
    let rows: CriticalBlocker[] = [];
    const store = new InMemoryPushSubscriptionStore();
    await store.save({
      uid: "uid-a",
      endpoint: "https://fcm.googleapis.com/send/1",
      keys: { p256dh: "p", auth: "a" },
      userAgent: "iPhone Safari",
      createdAt: NOW.toISOString(),
      lastUsedAt: null,
    });
    const sender = new InMemoryPushSender(opts.status ?? 201, opts.enabled ?? true);
    const now = opts.at ?? NOW;
    const ledger = new Ledger();
    const sent: Notice[] = [];
    const queue = { schedule: vi.fn(() => Promise.resolve()) };
    const sweep = new CriticalNotices({
      ledger,
      notifier: {
        notify: (n: Notice) =>
          opts.failEmail ? Promise.reject(new Error("down")) : (sent.push(n), Promise.resolve()),
      },
      queue,
      appUrl: APP,
      push: new NeedsYouPushes({ sender, store, appUrl: APP, now: () => now }),
      read: () =>
        Promise.resolve({
          notices: criticalNotices({
            inbox: { tickets: [], questions: [] },
            merges: [],
            blockers: rows,
            projects: [{ id: "ai", key: "AI" }],
            appUrl: APP,
          }),
          partial: false,
        }),
      now: () => now,
    });
    type Shown = { notification: { title: string; body: string; navigate: string } };
    const pushes = () =>
      sender.sent.map((m) => (JSON.parse(m.message.payload) as Shown).notification);
    const set = (r: CriticalBlocker[]) => {
      rows = r;
    };
    return { set, sweep, sent, queue, pushes, ledger, store };
  }

  it("GivenNewBlockerRows_WhenSwept_ThenOnePushPerRowBesideOneEmail", async () => {
    const t = await setup();
    t.set([red, quota, stalled]);
    expect(await t.sweep.sweep()).toBe("sent");
    expect(t.sent).toHaveLength(1);
    expect(t.pushes()).toEqual([
      {
        title: "Blocking all work",
        body: "Project AI",
        navigate: `${APP}/all/inbox?item=main_red%3Aacme%2Fsecret-repo`,
        tag: "blocks_all_work:AI",
        silent: false,
      },
      {
        title: "Auto-build paused for quota",
        body: "All projects",
        navigate: `${APP}/all/inbox?item=quota_paused`,
        tag: "quota_paused:all",
        silent: false,
      },
      {
        title: "Blocking all work",
        body: "Project AI",
        navigate: `${APP}/all/inbox?item=project_stalled%3Aai`,
        tag: "blocks_all_work:AI",
        silent: false,
      },
    ]);
  });

  it("GivenARowStillOpen_WhenSweptAgain_ThenNotPushedAgain", async () => {
    const t = await setup();
    t.set([red]);
    await t.sweep.sweep();
    t.set([red, quota]);
    await t.sweep.sweep();
    expect(t.pushes().map((p) => p.title)).toEqual([
      "Blocking all work",
      "Auto-build paused for quota",
    ]);
  });

  it("GivenAgentTextInTheRow_WhenPushed_ThenOnlyFixedPhrasesAndTheProjectKey", async () => {
    const t = await setup();
    t.set([red]);
    await t.sweep.sweep();
    const [p] = t.pushes();
    expect(`${p!.title} ${p!.body}`).not.toMatch(/secret-repo|Failing|AI-7|Main is red/);
    expect(new URL(p!.navigate).origin).toBe(APP);
  });

  it("GivenGitHubsLimit_WhenSwept_ThenNoPushAndNoEmail", async () => {
    const t = await setup();
    t.set([limited]);
    expect(await t.sweep.sweep()).toBe("none");
    expect(t.pushes()).toHaveLength(0);
  });

  it("GivenQuietHours_WhenSwept_ThenStillPushed", async () => {
    // 23:00 UTC: inside the default quiet hours (22:00 to 07:00 UTC).
    const t = await setup({ at: new Date("2026-12-13T23:00:00.000Z") });
    await t.store.putSettings(defaultPushSettings("uid-a", NOW));
    t.set([red, quota]);
    await t.sweep.sweep();
    expect(t.pushes()).toHaveLength(2);
  });

  it("GivenTheHourlyPushCapReached_WhenSwept_ThenHeldAndStillEmailed", async () => {
    const t = await setup();
    await t.store.updateSendState("uid-a", () => ({
      state: {
        uid: "uid-a",
        hour: NOW.toISOString().slice(0, 13),
        sentThisHour: PUSH_HOURLY_CAP,
        hourOverflowSent: true,
        day: NOW.toISOString().slice(0, 10),
        sentToday: PUSH_HOURLY_CAP,
        dayOverflowSent: false,
      },
      result: null,
    }));
    t.set([red]);
    expect(await t.sweep.sweep()).toBe("sent");
    expect(t.pushes()).toHaveLength(0);
    expect(t.sent).toHaveLength(1);
  });

  it("GivenTheEmailCapReached_WhenANewRowComes_ThenStillPushed", async () => {
    const t = await setup();
    for (let i = 0; i < CRITICAL_EMAIL_DAILY_CAP; i++) {
      t.set([blocker({ id: `main_red:acme/r${i}`, cause: "main_red" })]);
      await t.sweep.sweep();
    }
    t.set([red]);
    expect(await t.sweep.sweep()).toBe("capped");
    expect(t.sent).toHaveLength(CRITICAL_EMAIL_DAILY_CAP);
    // The first six rows used the hourly push cap (6): the seventh gets the one overflow push.
    expect(t.pushes()).toHaveLength(CRITICAL_EMAIL_DAILY_CAP + 1);
    expect(t.pushes().at(-1)!.title).toBe("More items need you");
  });

  it("GivenThePushFails_WhenSwept_ThenTheEmailStillGoesAndTheNextSweepIsQueued", async () => {
    const t = await setup({ status: 500 });
    t.set([red]);
    expect(await t.sweep.sweep()).toBe("sent");
    expect(t.sent).toHaveLength(1);
    expect(t.queue.schedule).toHaveBeenCalled();
  });

  it("GivenPushNotConfigured_WhenSwept_ThenTheEmailStillGoes", async () => {
    const t = await setup({ enabled: false });
    t.set([red]);
    expect(await t.sweep.sweep()).toBe("sent");
    expect(t.sent).toHaveLength(1);
    expect(t.pushes()).toHaveLength(0);
  });

  it("GivenTheEmailFailsAfterThePush_WhenSweptAgain_ThenNotPushedTwice", async () => {
    const t = await setup({ failEmail: true });
    t.set([red, quota]);
    expect(await t.sweep.sweep()).toBe("failed");
    await t.sweep.sweep();
    expect(t.pushes()).toHaveLength(2);
    expect(t.ledger.state?.critical?.open).toEqual(["main_red:acme/secret-repo", "quota_paused"]);
  });
});
