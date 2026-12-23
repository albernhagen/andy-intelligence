import { describe, expect, it, vi } from "vitest";
import type { EmailNotifyState, Notice, Stall, Ticket, WaitingMerge } from "@andy/contracts";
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
    expect(take.result).toEqual({ kind: "capped", count: 1 });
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
