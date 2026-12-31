import { InMemoryWorkTracker, type Ticket } from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WIDE_PLATFORM_FIX_PREFIX,
  WIDE_PLATFORM_FIX_WAITERS,
  markWide,
  unmarkWide,
} from "./platform-fix-waiters";

// AI-1460: a platform fix is told as blocking all work only once several tickets wait on it.
describe("markWide", () => {
  let tracker: InMemoryWorkTracker;
  let ai: string;
  let medi: string;
  let fix: Ticket;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    ai = (await tracker.createProject({ name: "AI", key: "AI" })).id;
    medi = (await tracker.createProject({ name: "MEDI", key: "MEDI" })).id;
    fix = await tracker.createTicket(ai, { title: "Fix platform: usage limit" }, "system");
  });
  afterEach(() => vi.restoreAllMocks());

  const wait = async (project: string) => {
    const t = await tracker.createTicket(project, { title: "Waits" }, "system");
    return tracker.updateTicket(project, t.id, { fields: { blockedBy: [fix.key] } }, "system");
  };
  const title = async () => (await tracker.getTicket(ai, fix.id))!.title;

  it("GivenEnoughWaitersInOneProject_WhenMarked_ThenItIsRetitledOnce", async () => {
    for (let i = 1; i < WIDE_PLATFORM_FIX_WAITERS; i++) await wait(medi);
    await wait(ai);
    await markWide(tracker, fix, medi);
    expect(await title()).toBe("Fix platform: usage limit");
    await wait(medi);
    await markWide(tracker, fix, medi);
    expect(await title()).toBe(`${WIDE_PLATFORM_FIX_PREFIX}usage limit`);
    await markWide(tracker, (await tracker.getTicket(ai, fix.id))!, medi);
    expect(await title()).toBe(`${WIDE_PLATFORM_FIX_PREFIX}usage limit`);
  });

  it("GivenAWaiterOfAWideFixCloses_WhenTooFewAreLeft_ThenTheTitleGoesBack", async () => {
    const waiters: Ticket[] = [];
    for (let i = 0; i <= WIDE_PLATFORM_FIX_WAITERS; i++) waiters.push(await wait(medi));
    await markWide(tracker, fix, medi);
    const close = async (t: Ticket) => {
      await tracker.updateTicket(medi, t.id, { fields: { archived: true } }, "system");
      await unmarkWide(tracker, ai, t);
    };
    await close(waiters[0]!);
    expect(await title()).toBe(`${WIDE_PLATFORM_FIX_PREFIX}usage limit`);
    await close(waiters[1]!);
    expect(await title()).toBe("Fix platform: usage limit");
  });

  it("GivenClosedWaitersOrAnotherTitle_WhenMarked_ThenNothingChanges", async () => {
    for (let i = 0; i < WIDE_PLATFORM_FIX_WAITERS; i++) {
      const t = await wait(medi);
      await tracker.updateTicket(medi, t.id, { fields: { archived: true } }, "system");
    }
    await markWide(tracker, fix, medi);
    expect(await title()).toBe("Fix platform: usage limit");
    const other = { ...fix, title: "Find why MEDI-1's build failed" };
    await markWide(tracker, other, medi);
    expect(await title()).toBe("Fix platform: usage limit");
  });
});
