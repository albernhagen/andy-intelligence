import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";
import {
  IDLE_AFTER_MS,
  IDLE_POLL_MS,
  isUnreachable,
  LIVE_POLL_MS,
  type LiveSignalSource,
  LiveUpdates,
  pollInterval,
} from "./live";

const at = (over: Partial<Parameters<typeof pollInterval>[0]> = {}) =>
  pollInterval({ pace: "live", inFlight: false, idle: false, failures: 0, ...over });

describe("pollInterval (AI-9)", () => {
  it("GivenALiveViewAndAndyActive_WhenComputed_ThenPollsEveryFiveSeconds", () => {
    expect(at()).toBe(5_000);
    expect(LIVE_POLL_MS).toBe(5_000);
  });

  it("GivenAndyIdleAndNothingInFlight_WhenComputed_ThenSlowsToSixtySeconds", () => {
    expect(at({ idle: true })).toBe(60_000);
  });

  it("GivenAndyIdleButARunInFlight_WhenComputed_ThenStaysAtFiveSeconds", () => {
    expect(at({ idle: true, inFlight: true })).toBe(5_000);
  });

  it("GivenASlowView_WhenComputed_ThenPollsEverySixtySecondsUnlessARunIsInFlight", () => {
    expect(at({ pace: "slow" })).toBe(60_000);
    expect(at({ pace: "slow", inFlight: true })).toBe(5_000);
  });

  it("GivenConsecutiveFailures_WhenComputed_ThenBacksOffByDoublingUpToSixtySeconds", () => {
    expect([1, 2, 3, 4, 10, 1000].map((failures) => at({ failures }))).toEqual([
      10_000, 20_000, 40_000, 60_000, 60_000, 60_000,
    ]);
  });

  it("GivenTheSignalListenerConnected_WhenComputed_ThenEveryViewPollsEverySixtySeconds", () => {
    expect(at({ pushed: true })).toBe(60_000);
    expect(at({ pushed: true, inFlight: true })).toBe(60_000);
    expect(at({ pushed: true, failures: 1 })).toBe(60_000);
  });

  it("GivenAnyInput_WhenComputed_ThenTheIntervalStaysBetweenTheFloorAndTheCap", () => {
    for (const pace of ["live", "slow"] as const)
      for (const idle of [true, false])
        for (const inFlight of [true, false])
          for (const failures of [-5, 0, 1, 7, Number.MAX_SAFE_INTEGER])
            for (const pushed of [true, false]) {
              const ms = pollInterval({ pace, idle, inFlight, failures, pushed });
              expect(ms).toBeGreaterThanOrEqual(LIVE_POLL_MS);
              expect(ms).toBeLessThanOrEqual(IDLE_POLL_MS);
            }
  });
});

describe("isUnreachable", () => {
  it("GivenANetworkErrorOrA5xx_WhenChecked_ThenUpdatesAreDelayed", () => {
    expect(isUnreachable(new TypeError("Failed to fetch"))).toBe(true);
    expect(isUnreachable(new ApiError(503, "unavailable"))).toBe(true);
  });

  it("GivenA4xx_WhenChecked_ThenTheApiWasReached", () => {
    expect(isUnreachable(new ApiError(404, "not found"))).toBe(false);
    expect(isUnreachable(new ApiError(409, "conflict"))).toBe(false);
  });
});

describe("LiveUpdates", () => {
  function setup() {
    let now = 1_000_000;
    const queryClient = new QueryClient();
    const refetch = vi.spyOn(queryClient, "refetchQueries").mockResolvedValue();
    const live = new LiveUpdates(queryClient, () => now);
    return { live, refetch, advance: (ms: number) => (now += ms) };
  }

  it("GivenNoInputForFiveMinutes_WhenAsked_ThenItIsIdleAndPollsSlowly", () => {
    const { live, advance } = setup();
    advance(IDLE_AFTER_MS - 1);
    expect(live.interval("live")).toBe(LIVE_POLL_MS);
    advance(1);
    expect(live.isIdle()).toBe(true);
    expect(live.interval("live")).toBe(IDLE_POLL_MS);
  });

  it("GivenAndyIdle_WhenHeMovesTheMouse_ThenTheLiveViewsOnScreenRefetchAtOnce", () => {
    const { live, refetch, advance } = setup();
    live.noteInput();
    expect(refetch).not.toHaveBeenCalled();
    advance(IDLE_AFTER_MS);
    live.noteInput();
    expect(refetch).toHaveBeenCalledTimes(1);
    const [filters, options] = refetch.mock.calls[0]!;
    expect(filters?.type).toBe("active");
    expect(options).toEqual({ cancelRefetch: false });
    const query = (meta?: Record<string, unknown>) => ({ meta }) as never;
    expect(filters?.predicate?.(query({ live: true }))).toBe(true);
    expect(filters?.predicate?.(query(undefined))).toBe(false);
    expect(live.interval("live")).toBe(LIVE_POLL_MS);
  });

  it("GivenAndyIdle_WhenTheTabBecomesVisible_ThenHeIsActiveWithoutASecondRefetch", () => {
    const { live, refetch, advance } = setup();
    advance(IDLE_AFTER_MS * 2);
    live.noteVisible();
    expect(refetch).not.toHaveBeenCalled();
    expect(live.isIdle()).toBe(false);
  });

  it("GivenSeveralViewsFailingInOneRound_WhenCounted_ThenItIsOneFailure", () => {
    const { live, advance } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    live.noteResult(false);
    live.noteResult(false);
    live.noteResult(false);
    expect(live.interval("live")).toBe(10_000);
    advance(10_000);
    live.noteResult(false);
    live.noteResult(false);
    expect(live.interval("live")).toBe(20_000);
  });

  it("GivenFailedRounds_WhenOneReachesTheApi_ThenDelayedClearsAndBackoffResets", () => {
    const { live, advance } = setup();
    const changes = vi.fn();
    live.subscribe(changes);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    live.noteResult(false);
    advance(10_000);
    live.noteResult(false);
    expect(live.delayed()).toBe(true);
    expect(live.interval("live")).toBe(20_000);
    live.noteResult(true);
    live.noteResult(true);
    expect(live.delayed()).toBe(false);
    expect(live.interval("live")).toBe(LIVE_POLL_MS);
    expect(changes).toHaveBeenCalledTimes(3);
  });

  it("GivenTheSignalListenerConnected_WhenAndyComesBackFromIdle_ThenNoExtraRefetch", () => {
    const { live, refetch, advance } = setup();
    const stop = live.watchSignals(
      { listen: (_scope, h) => (h.versions(new Map([["ai", 1]])), () => {}) },
      { kind: "all" },
    );
    refetch.mockClear();
    advance(IDLE_AFTER_MS);
    live.noteInput();
    expect(refetch).not.toHaveBeenCalled();
    stop();
  });
});

describe("LiveUpdates.watchSignals (AI-842)", () => {
  type Handlers = Parameters<LiveSignalSource["listen"]>[1];
  type Listening = { scope: unknown; handlers: Handlers; stop: () => void };

  afterEach(() => vi.restoreAllMocks());

  function setup() {
    const queryClient = new QueryClient();
    const refetch = vi.spyOn(queryClient, "refetchQueries").mockResolvedValue();
    const live = new LiveUpdates(queryClient);
    const listening: Listening[] = [];
    const source: LiveSignalSource = {
      listen: (scope, handlers) => {
        const stop = vi.fn();
        listening.push({ scope, handlers, stop });
        return stop;
      },
    };
    const last = () => listening[listening.length - 1]!;
    const send = (entries: [string, number][]) => last().handlers.versions(new Map(entries));
    return { live, refetch, source, listening, last, send };
  }

  function setVisibility(state: DocumentVisibilityState) {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("GivenAVisibleTab_WhenTheFirstSnapshotArrives_ThenPollsEverySixtySecondsAndRefetchesOnce", () => {
    const { live, refetch, source, listening, send } = setup();
    const stop = live.watchSignals(source, { kind: "project", projectId: "ai" });
    expect(listening).toHaveLength(1);
    expect(listening[0]!.scope).toEqual({ kind: "project", projectId: "ai" });
    expect(live.interval("live")).toBe(LIVE_POLL_MS);

    send([["ai", 3]]);
    expect(live.isPushed()).toBe(true);
    expect(live.interval("live", true)).toBe(IDLE_POLL_MS);
    expect(refetch).toHaveBeenCalledTimes(1);
    stop();
  });

  it("GivenAConnectedListener_WhenAVersionMovesOrAProjectAppears_ThenTheLiveViewsRefetch", () => {
    const { live, refetch, source, send } = setup();
    const stop = live.watchSignals(source, { kind: "all" });
    send([["ai", 3]]);
    refetch.mockClear();

    send([["ai", 3]]);
    expect(refetch).not.toHaveBeenCalled();
    send([["ai", 4]]);
    expect(refetch).toHaveBeenCalledTimes(1);
    send([
      ["ai", 4],
      ["web", 1],
    ]);
    expect(refetch).toHaveBeenCalledTimes(2);
    // A project that leaves the snapshot (deleted, or no longer readable) refetches too.
    send([["web", 1]]);
    expect(refetch).toHaveBeenCalledTimes(3);
    const [filters, options] = refetch.mock.calls[0]!;
    expect(filters?.type).toBe("active");
    expect(options).toEqual({ cancelRefetch: false });
    expect(filters?.predicate?.({ meta: { live: true } } as never)).toBe(true);
    expect(filters?.predicate?.({ meta: undefined } as never)).toBe(false);
    stop();
  });

  it("GivenAConnectedListener_WhenItIsLost_ThenFallsBackToFiveSecondsAtOnce", () => {
    const { live, refetch, source, last, send } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = live.watchSignals(source, { kind: "project", projectId: "ai" });
    send([["ai", 1]]);
    refetch.mockClear();

    last().handlers.lost(new Error("permission-denied"));
    expect(live.isPushed()).toBe(false);
    expect(live.interval("live")).toBe(LIVE_POLL_MS);
    expect(refetch).toHaveBeenCalledTimes(1);
    // A lost listener is not an unreachable API: no "Updates delayed".
    expect(live.delayed()).toBe(false);

    // Back online: a snapshot reconnects and refetches.
    send([["ai", 2]]);
    expect(live.isPushed()).toBe(true);
    expect(refetch).toHaveBeenCalledTimes(2);
    stop();
  });

  it("GivenAListener_WhenTheTabHidesAndShows_ThenItStopsAndListensAgain", () => {
    const { live, refetch, source, listening, send } = setup();
    const stop = live.watchSignals(source, { kind: "project", projectId: "ai" });
    send([["ai", 1]]);
    refetch.mockClear();

    setVisibility("hidden");
    expect(listening[0]!.stop).toHaveBeenCalledTimes(1);
    expect(live.isPushed()).toBe(false);
    // A late snapshot from the stopped listener changes nothing.
    listening[0]!.handlers.versions(new Map([["ai", 2]]));
    expect(live.isPushed()).toBe(false);
    expect(refetch).not.toHaveBeenCalled();

    setVisibility("visible");
    expect(listening).toHaveLength(2);
    stop();
    expect(listening[1]!.stop).toHaveBeenCalledTimes(1);
  });

  it("GivenAHiddenTab_WhenWatchStarts_ThenNoListenerIsOpened", () => {
    const { live, source, listening } = setup();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const stop = live.watchSignals(source, { kind: "all" });
    expect(listening).toHaveLength(0);
    stop();
  });
});
