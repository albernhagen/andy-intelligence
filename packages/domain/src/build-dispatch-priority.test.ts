import { InMemoryRunStore, InMemoryWorkTracker, type ProjectPriority } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { MAX_SLOT_WAIT_MS } from "./dispatch-order";
import { RunService } from "./runs";

/** AI-1061 (ADR-0603): waking projects idle on the global cap reads their project priority. */
describe("BuildDispatcher.wakeGlobalCapWaiters by project priority (AI-1061)", () => {
  const start = Date.parse("2026-11-05T12:00:00.000Z");
  let tracker: InMemoryWorkTracker;
  let dispatcher: BuildDispatcher;
  let clock: number;
  let woken: string[];

  /** A project idle on the global cap since `minute`, with the priority given (none: unset). */
  const waiter = async (key: string, minute: number, dispatchPriority?: ProjectPriority) => {
    const p = await tracker.createProject({ name: key, key, repos: [] });
    await tracker.updateProject(p.id, {
      lastDispatch: {
        decision: "global_cap",
        at: new Date(start + minute * 60_000).toISOString(),
      },
      ...(dispatchPriority ? { dispatchPriority } : {}),
    });
    return p.id;
  };
  const keyOf = async (id: string) => (await tracker.getProject(id))!.key;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = start + 10 * 60_000;
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    const runStore = new InMemoryRunStore(now);
    const runs = new RunService(tracker, runStore, null, now, null, async () => {}, null);
    dispatcher = new BuildDispatcher(tracker, runStore, runs, now);
    woken = [];
    vi.spyOn(dispatcher, "next").mockImplementation(async (id) => {
      woken.push(await keyOf(id));
      return null;
    });
  });

  it("GivenWaitersOfEachPriority_WhenASlotFrees_ThenHighIsWokenFirstThenNormalThenLow", async () => {
    await waiter("L", 1, "low");
    await waiter("N", 2);
    await waiter("H", 9, "high");
    await dispatcher.wakeGlobalCapWaiters("none");
    expect(woken).toEqual(["H", "N", "L"]);
  });

  it("GivenALowPriorityWaiterPastTheBound_WhenASlotFrees_ThenItIsWokenFirst", async () => {
    await waiter("L", 1, "low");
    await waiter("H", 9, "high");
    clock = start + 60_000 + MAX_SLOT_WAIT_MS + 1;
    await dispatcher.wakeGlobalCapWaiters("none");
    expect(woken).toEqual(["L", "H"]);
  });

  it("GivenAPriorityChangedInSettings_WhenTheNextSlotFrees_ThenTheNewPriorityIsUsed", async () => {
    await waiter("B", 1);
    const c = await waiter("C", 2);
    await dispatcher.wakeGlobalCapWaiters("none");
    expect(woken).toEqual(["B", "C"]);
    woken = [];
    await tracker.updateProject(c, { dispatchPriority: "high" });
    await dispatcher.wakeGlobalCapWaiters("none");
    expect(woken).toEqual(["C", "B"]);
  });
});
