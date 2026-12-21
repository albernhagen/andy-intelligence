import {
  InMemoryLiveSignals,
  InMemoryProjectVersions,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type LiveSignals,
} from "@andy/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveSignalReaderLog, nextReaders, READER_RETRY_AFTER_MS } from "./live-signals";
import { ALL_PROJECTS, bumpOnWrite, withLiveSignals } from "./project-versions";

const allowList = new Set(["andy@example.com", "sam@example.com"]);
const allowed = (email: string) => allowList.has(email.toLowerCase());

afterEach(() => vi.restoreAllMocks());

describe("withLiveSignals", () => {
  it("GivenAProjectBump_WhenItLands_ThenItsSignalMovesOnceWithTheReaders", async () => {
    const signals = new InMemoryLiveSignals();
    await signals.updateReaders(() => ({ u1: "andy@example.com" }));
    const versions = withLiveSignals(new InMemoryProjectVersions(), signals);
    await versions.bump("ai");
    await versions.bump("ai");
    expect(await versions.get("ai")).toBe(2);
    expect(await signals.get("ai")).toEqual({ version: 2, readers: ["u1"] });
  });

  it("GivenTheAllProjectsCounter_WhenBumped_ThenNoSignal", async () => {
    const signals = new InMemoryLiveSignals();
    const versions = withLiveSignals(new InMemoryProjectVersions(), signals);
    await versions.bump(ALL_PROJECTS);
    expect(await versions.get(ALL_PROJECTS)).toBe(1);
    expect(await signals.get(ALL_PROJECTS)).toBeNull();
  });

  it("GivenATicketWrite_WhenBumpOnWriteRuns_ThenTheProjectSignalHoldsNoTicketData", async () => {
    const signals = new InMemoryLiveSignals();
    await signals.updateReaders(() => ({ u1: "andy@example.com" }));
    const versions = withLiveSignals(new InMemoryProjectVersions(), signals);
    const raw = new InMemoryWorkTracker();
    await raw.createProject({ name: "Andy Intelligence", key: "AI" });
    const { tracker } = bumpOnWrite(raw, new InMemoryRunStore(), versions);
    await tracker.createTicket("ai", { title: "Secret title" }, "andy");
    const signal = await signals.get("ai");
    expect(signal).toEqual({ version: 1, readers: ["u1"] });
    expect(JSON.stringify(signal)).not.toContain("Secret");
  });

  it("GivenPublishFails_WhenBumped_ThenTheBumpStandsAndTheFailureIsLogged", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing: LiveSignals = {
      publish: () => Promise.reject(new Error("unavailable")),
      get: () => Promise.resolve(null),
      updateReaders: () => Promise.resolve(false),
    };
    const versions = withLiveSignals(new InMemoryProjectVersions(), failing);
    await versions.bump("ai");
    expect(await versions.get("ai")).toBe(1);
    expect(String(error.mock.calls[0]?.[0])).toContain("live signal publish failed");
  });
});

describe("nextReaders", () => {
  it("GivenANewAllowListedUser_WhenRecorded_ThenAddedLowerCased", () => {
    expect(nextReaders({}, "u1", "Andy@Example.com", allowed)).toEqual({
      u1: "andy@example.com",
    });
  });

  it("GivenAKnownUser_WhenRecordedAgain_ThenNoChange", () => {
    expect(nextReaders({ u1: "andy@example.com" }, "u1", "andy@example.com", allowed)).toBeNull();
  });

  it("GivenAReaderLeftTheAllowList_WhenAnyoneIsRecorded_ThenDropped", () => {
    expect(
      nextReaders(
        { u1: "andy@example.com", u9: "gone@example.com" },
        "u1",
        "andy@example.com",
        allowed,
      ),
    ).toEqual({ u1: "andy@example.com" });
  });

  it("GivenAnEmailNotAllowListed_WhenRecorded_ThenNotAdded", () => {
    expect(nextReaders({}, "u9", "gone@example.com", allowed)).toBeNull();
  });
});

describe("LiveSignalReaderLog", () => {
  it("GivenASignIn_WhenRecorded_ThenEveryExistingSignalGetsTheNewReader", async () => {
    const signals = new InMemoryLiveSignals();
    await signals.publish("ai");
    await signals.publish("ops");
    const log = new LiveSignalReaderLog(signals, allowed);
    await log.record("u1", "andy@example.com");
    await log.record("u2", "sam@example.com");
    expect(await signals.get("ai")).toEqual({ version: 1, readers: ["u1", "u2"] });
    expect(await signals.get("ops")).toEqual({ version: 1, readers: ["u1", "u2"] });
  });

  it("GivenAUserAlreadyRecorded_WhenTheyRequestAgain_ThenNoStoreCall", async () => {
    const signals = new InMemoryLiveSignals();
    const update = vi.spyOn(signals, "updateReaders");
    const log = new LiveSignalReaderLog(signals, allowed);
    await log.record("u1", "andy@example.com");
    await log.record("u1", "andy@example.com");
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("GivenParallelRequests_WhenRecorded_ThenOneStoreCall", async () => {
    const signals = new InMemoryLiveSignals();
    const update = vi.spyOn(signals, "updateReaders");
    const log = new LiveSignalReaderLog(signals, allowed);
    await Promise.all([
      log.record("u1", "andy@example.com"),
      log.record("u1", "andy@example.com"),
      log.record("u1", "andy@example.com"),
    ]);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("GivenTheStoreFails_WhenRecorded_ThenLoggedAndRetriedOnlyAfterAMinute", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const signals = new InMemoryLiveSignals();
    const update = vi
      .spyOn(signals, "updateReaders")
      .mockRejectedValueOnce(new Error("unavailable"));
    let now = 1_000;
    const log = new LiveSignalReaderLog(signals, allowed, () => now);
    await log.record("u1", "andy@example.com");
    expect(String(error.mock.calls[0]?.[0])).not.toContain("andy@example.com");
    now += READER_RETRY_AFTER_MS - 1;
    await log.record("u1", "andy@example.com");
    expect(update).toHaveBeenCalledTimes(1);
    now += 1;
    await log.record("u1", "andy@example.com");
    expect(update).toHaveBeenCalledTimes(2);
    await signals.publish("ai");
    expect((await signals.get("ai"))?.readers).toEqual(["u1"]);
  });
});
