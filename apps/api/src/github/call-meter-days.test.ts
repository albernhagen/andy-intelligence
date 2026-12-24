import { InMemoryCodeHostCallDayStore } from "@andy/contracts";
import type { GitHubCall } from "@andy/github";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asCaller, measureReads, noteProject } from "../read-meter";
import {
  MAX_PENDING_DAYS,
  countGitHubCall,
  flushGitHubCalls,
  storeCallDays,
  storeCallDaysIn,
} from "./call-meter";

/** AI-1060: GitHub calls added per project and UTC day, for Insights. */

const call: GitHubCall = {
  route: "GET /repos/{owner}/{repo}/pulls",
  status: 200,
  remaining: 4000,
  limit: 5000,
  refused: false,
  app: false,
};
const DAY = "2026-12-22T00:00:00.000Z";

describe("GitHub call days (AI-1060)", () => {
  let store: InMemoryCodeHostCallDayStore;
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-22T15:00:00Z") });
    store = new InMemoryCodeHostCallDayStore();
    storeCallDaysIn(store);
  });
  afterEach(() => {
    storeCallDaysIn(null);
    // The per-caller tally is module state other test files read: leave it empty.
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    flushGitHubCalls();
    log.mockRestore();
    vi.useRealTimers();
  });

  it("GivenCallsForAProject_WhenStored_ThenTheyAddToItsDay", async () => {
    await measureReads(
      async () => {
        countGitHubCall(call);
        countGitHubCall(call);
      },
      "dispatch",
      "ai",
    );
    await asCaller("webhook push", async () => {
      noteProject("medi");
      countGitHubCall(call);
    });
    await storeCallDays();
    expect(await store.list("ai", [DAY])).toEqual([{ projectId: "ai", day: DAY, calls: 2 }]);
    expect((await store.list("medi", [DAY]))[0]?.calls).toBe(1);
  });

  it("GivenACallForNoProject_WhenStored_ThenItAddsToThePlatformRow", async () => {
    countGitHubCall(call);
    await storeCallDays();
    expect(await store.list(null, [DAY])).toEqual([{ projectId: null, day: DAY, calls: 1 }]);
  });

  it("GivenCallsEitherSideOfMidnight_WhenStored_ThenEachDayGetsItsOwn", async () => {
    vi.setSystemTime(new Date("2026-12-21T23:59:59Z"));
    countGitHubCall(call);
    vi.setSystemTime(new Date("2026-12-22T00:00:01Z"));
    countGitHubCall(call);
    await storeCallDays();
    const days = await store.list(null, ["2026-12-21T00:00:00.000Z", DAY]);
    expect(days.map((d) => d.calls)).toEqual([1, 1]);
  });

  it("GivenTheStoreFails_WhenStored_ThenCountsAreKeptLoggedAndAddedNextTime", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    store.failNext = true;
    await measureReads(async () => countGitHubCall(call), "dispatch", "ai");
    await storeCallDays();
    expect(await store.list("ai", [DAY])).toEqual([]);
    expect(log.mock.calls.some(([l]) => String(l).includes("github call days not stored"))).toBe(
      true,
    );
    log.mockRestore();
    await measureReads(async () => countGitHubCall(call), "dispatch", "ai");
    await storeCallDays();
    expect((await store.list("ai", [DAY]))[0]?.calls).toBe(2);
  });

  it("GivenMoreProjectIdsThanTheCap_WhenCounted_ThenTheRestCountUnderThePlatform", async () => {
    for (let i = 0; i < MAX_PENDING_DAYS + 3; i++) {
      await measureReads(async () => countGitHubCall(call), "dispatch", `p${i}`);
    }
    await storeCallDays();
    expect((await store.list("p0", [DAY]))[0]?.calls).toBe(1);
    expect(await store.list(`p${MAX_PENDING_DAYS + 1}`, [DAY])).toEqual([]);
    expect((await store.list(null, [DAY]))[0]?.calls).toBe(3);
  });

  it("GivenNoStore_WhenCalled_ThenNothingIsKept", async () => {
    storeCallDaysIn(null);
    expect(() => countGitHubCall(call)).not.toThrow();
    storeCallDaysIn(store);
    await storeCallDays();
    expect(await store.list(null, [DAY])).toEqual([]);
  });

  it("GivenAnUnknownProjectId_WhenStored_ThenItAddsToThePlatformRow", async () => {
    storeCallDaysIn(store, async () => ["ai"]);
    await measureReads(async () => countGitHubCall(call), "dispatch", "ai");
    await measureReads(async () => countGitHubCall(call), "dispatch", "made-up");
    countGitHubCall(call);
    await storeCallDays();
    expect((await store.list("ai", [DAY]))[0]?.calls).toBe(1);
    expect(await store.list("made-up", [DAY])).toEqual([]);
    expect((await store.list(null, [DAY]))[0]?.calls).toBe(2);
  });

  it("GivenTheProjectListFails_WhenStored_ThenCountsWaitAndNothingThrows", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let fail = true;
    storeCallDaysIn(store, async () => {
      if (fail) throw new Error("down");
      return ["ai"];
    });
    await measureReads(async () => countGitHubCall(call), "dispatch", "made-up");
    await storeCallDays();
    expect(await store.list(null, [DAY])).toEqual([]);
    fail = false;
    await storeCallDays();
    log.mockRestore();
    expect((await store.list(null, [DAY]))[0]?.calls).toBe(1);
  });

  it("GivenTheListWasReadRecently_WhenStoredAgain_ThenItIsNotReadUntilFiveMinutesPass", async () => {
    const list = vi.fn(async () => ["ai"]);
    storeCallDaysIn(store, list);
    countGitHubCall(call);
    await storeCallDays();
    countGitHubCall(call);
    await storeCallDays();
    expect(list).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-22T15:05:01Z"));
    countGitHubCall(call);
    await storeCallDays();
    expect(list).toHaveBeenCalledTimes(2);
  });
});
