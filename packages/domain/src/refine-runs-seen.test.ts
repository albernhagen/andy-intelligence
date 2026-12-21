import { InMemoryRunStore, type Run } from "@andy/contracts";
import { countReads } from "@andy/contracts/testing";
import { describe, expect, it, vi } from "vitest";
import {
  REFINE_RUNS_ENDED_LIMIT,
  REFINE_RUNS_MAX_AGE_MS,
  RefineRunsSeen,
} from "./refine-runs-seen";

const ROUTE = { harness: "claude-code", provider: "claude-sub", model: "opus" } as const;

async function setup() {
  let ms = Date.parse("2026-12-20T20:00:00.000Z");
  const now = () => new Date(ms);
  const raw = new InMemoryRunStore(now);
  const counted = countReads(raw);
  const seen = new RefineRunsSeen(counted.store, now);
  /** A refine task on `ticketId` that ran and ended now. */
  const refined = async (ticketId: string, step: Run["step"] = "refine") => {
    const run = await raw.create({ projectId: "ai", ticketId, step, route: ROUTE, tier: "strong" });
    return raw.update(
      run.id,
      { status: "succeeded", startedAt: now().toISOString(), endedAt: now().toISOString() },
      ["queued"],
    );
  };
  const tick = (n: number) => (ms += n);
  /** The first dispatch event, two minutes after the tasks so far ended (past the overlap). */
  const first = async (...tickets: string[]) => {
    tick(2 * 60_000);
    await seen.refresh("ai", []);
    for (const t of tickets) await seen.forTicket("ai", t);
  };
  return { raw, counted, seen, refined, tick, first };
}

describe("RefineRunsSeen (AI-1040)", () => {
  it("GivenNothingChanged_WhenADispatchReadsAgain_ThenOnlyTheEndedSinceReadIsMade", async () => {
    const s = await setup();
    for (let i = 0; i < 20; i++) await s.refined(`t${i}`);
    await s.first(...Array.from({ length: 20 }, (_, i) => `t${i}`));
    s.tick(60_000);
    s.counted.reset();

    await s.seen.refresh("ai", []);
    for (let i = 0; i < 20; i++) {
      expect(await s.seen.forTicket("ai", `t${i}`)).toHaveLength(1);
    }

    expect(s.counted.reads()).toBe(1);
  });

  it("GivenARefineEndedSince_WhenRefreshed_ThenOnlyItsTicketIsReadAgain", async () => {
    const s = await setup();
    await s.refined("a");
    await s.refined("b");
    await s.first("a", "b");
    s.tick(60_000);
    // Created and ended between two dispatch events.
    await s.refined("a");
    await s.refined("b", "build");
    s.tick(1_000);
    s.counted.reset();

    await s.seen.refresh("ai", []);
    expect(await s.seen.forTicket("ai", "a")).toHaveLength(2);
    expect(await s.seen.forTicket("ai", "b")).toHaveLength(1);

    // The ended-since read (one query) and ticket a's refines (two).
    expect(s.counted.reads()).toBe(3);
  });

  it("GivenATaskInFlight_WhenRefreshed_ThenItsTicketIsReadAgain", async () => {
    const s = await setup();
    await s.seen.refresh("ai", []);
    expect(await s.seen.forTicket("ai", "a")).toEqual([]);
    const running = await s.raw.create({
      projectId: "ai",
      ticketId: "a",
      step: "refine",
      route: ROUTE,
      tier: "strong",
    });

    await s.seen.refresh("ai", [running]);

    expect((await s.seen.forTicket("ai", "a")).map((r) => r.id)).toEqual([running.id]);
  });

  it("GivenMoreEndedTasksThanTheLimit_WhenRefreshed_ThenEveryTicketIsReadAgain", async () => {
    const s = await setup();
    await s.refined("a");
    await s.first("a");
    for (let i = 0; i <= REFINE_RUNS_ENDED_LIMIT; i++) await s.refined(`other${i}`, "build");
    s.counted.reset();

    await s.seen.refresh("ai", []);
    await s.seen.forTicket("ai", "a");

    // The ended-since read (one query, counted once) and ticket a again.
    expect(s.counted.reads()).toBe(2);
  });

  it("GivenTheEndedReadFails_WhenRefreshed_ThenEveryTicketIsReadAgain", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const s = await setup();
    await s.refined("a");
    await s.first("a");
    vi.spyOn(s.raw, "listEndedBetween").mockRejectedValue(new Error("down"));
    s.counted.reset();

    await s.seen.refresh("ai", []);
    expect(await s.seen.forTicket("ai", "a")).toHaveLength(1);

    expect(s.counted.reads()).toBe(1);
    vi.restoreAllMocks();
  });

  it("GivenEntriesSixHoursOld_WhenRefreshed_ThenEveryTicketIsReadAgain", async () => {
    const s = await setup();
    await s.refined("a");
    await s.first("a");
    s.tick(REFINE_RUNS_MAX_AGE_MS);
    s.counted.reset();

    await s.seen.refresh("ai", []);
    await s.seen.forTicket("ai", "a");

    // No ended-since read: the entries start again.
    expect(s.counted.reads()).toBe(1);
  });

  it("GivenARefreshWhileATicketIsRead_WhenTheReadReturns_ThenItIsNotKept", async () => {
    // A read that began before a task was created and ended must not outlive the refresh that
    // passed that task.
    const s = await setup();
    await s.first();
    const list = s.raw.listForTicket.bind(s.raw);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(s.raw, "listForTicket").mockImplementationOnce(async (...args) => {
      const before = await list(...args);
      await gate;
      return before;
    });
    const reading = s.seen.forTicket("ai", "a");
    await new Promise((r) => setTimeout(r, 0));
    await s.refined("a");
    s.tick(1_000);
    await s.seen.refresh("ai", []);
    release();
    expect(await reading).toEqual([]);

    expect(await s.seen.forTicket("ai", "a")).toHaveLength(1);
    vi.restoreAllMocks();
  });
});
