import type { DispatchDecision, LastDispatch, ProjectPriority } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { MAX_ACTIVE_RUNS_GLOBAL, MAX_ACTIVE_RUNS_QUOTA_UNKNOWN } from "./dispatch-caps";
import {
  MAX_PROJECTS_WOKEN_PER_RUN_END,
  MAX_SLOT_WAIT_MS,
  dispatchOrder,
  wakeAfterRunEnd,
} from "./dispatch-order";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 12, 0, minute)).toISOString();
const project = (
  id: string,
  decision: DispatchDecision | null,
  minute = 0,
  dispatchPriority?: ProjectPriority,
) => ({
  id,
  lastDispatch: decision ? { decision, at: at(minute) } : null,
  ...(dispatchPriority ? { dispatchPriority } : {}),
});
/** A clock inside every test's starvation bound: the times above are minutes 0 to 20. */
const NOW = new Date(at(20));

describe("dispatchOrder", () => {
  it("GivenAProjectIdleOnTheGlobalCap_WhenAnotherProjectFreesASlot_ThenTheWaiterComesBeforeTheFreeingProject", () => {
    const order = dispatchOrder(
      [project("A", "started", 1), project("B", "global_cap", 5)],
      "A",
      NOW,
    );
    expect(order).toEqual(["B", "A"]);
  });

  it("GivenAProjectIdleOnTheWarnCap_WhenAnotherProjectFreesASlot_ThenTheWaiterComesFirst", () => {
    const order = dispatchOrder(
      [project("A", "started", 1), project("C", "nothing_ready", 0), project("B", "quota_warn", 5)],
      "A",
      NOW,
    );
    expect(order).toEqual(["B", "C", "A"]);
  });

  it("GivenSeveralWaiters_WhenOrdered_ThenTheLongestWaitingGoesFirst", () => {
    const order = dispatchOrder(
      [project("A", "global_cap", 1), project("B", "global_cap", 9), project("C", "global_cap", 3)],
      "A",
      NOW,
    );
    expect(order).toEqual(["C", "B", "A"]);
  });

  it("GivenProjectsNotOnTheGlobalCap_WhenOrdered_ThenTheyComeAfterTheWaitersOldestDecisionFirst", () => {
    const order = dispatchOrder(
      [
        project("A", "started", 0),
        project("B", "nothing_ready", 8),
        project("C", null),
        project("D", "global_cap", 9),
        project("E", "project_cap", 2),
      ],
      "A",
      NOW,
    );
    expect(order).toEqual(["D", "C", "E", "B", "A"]);
  });

  describe("by project priority (AI-1061)", () => {
    it("GivenWaitersOfEachPriority_WhenOrdered_ThenHighGoesFirstThenNormalThenLow", () => {
      const order = dispatchOrder(
        [
          project("A", "started", 0),
          project("L", "global_cap", 1, "low"),
          project("N", "global_cap", 2, "normal"),
          project("H", "global_cap", 9, "high"),
        ],
        "A",
        NOW,
      );
      expect(order).toEqual(["H", "N", "L", "A"]);
    });

    it("GivenTwoWaitersOfOnePriority_WhenOrdered_ThenTheLongestWaitingGoesFirst", () => {
      const order = dispatchOrder(
        [
          project("A", "started", 0),
          project("H2", "global_cap", 7, "high"),
          project("N", "global_cap", 1),
          project("H1", "global_cap", 3, "high"),
        ],
        "A",
        NOW,
      );
      expect(order).toEqual(["H1", "H2", "N", "A"]);
    });

    it("GivenAProjectWithNoPriorityStored_WhenOrdered_ThenItRanksAsNormal", () => {
      const order = dispatchOrder(
        [
          project("A", "started", 0),
          project("L", "global_cap", 1, "low"),
          project("U", "global_cap", 5),
          project("N", "global_cap", 3, "normal"),
        ],
        "A",
        NOW,
      );
      expect(order).toEqual(["N", "U", "L", "A"]);
    });

    it("GivenALowPriorityWaiterPastTheBound_WhenOrdered_ThenItGoesBeforeHigherPriorities", () => {
      const now = new Date(Date.parse(at(1)) + MAX_SLOT_WAIT_MS + 60_000);
      const order = dispatchOrder(
        [
          project("A", "started", 0),
          project("H", "global_cap", 20, "high"),
          project("L", "global_cap", 1, "low"),
        ],
        "A",
        now,
      );
      expect(order).toEqual(["L", "H", "A"]);
    });

    it("GivenALowPriorityWaiterAtTheBound_WhenOrdered_ThenItStillWaitsBehindHigherPriorities", () => {
      const now = new Date(Date.parse(at(1)) + MAX_SLOT_WAIT_MS);
      const order = dispatchOrder(
        [
          project("A", "started", 0),
          project("H", "global_cap", 20, "high"),
          project("L", "global_cap", 1, "low"),
        ],
        "A",
        now,
      );
      expect(order).toEqual(["H", "L", "A"]);
    });

    it("GivenAHighPriorityProjectNotWaitingOnTheCap_WhenOrdered_ThenItComesAfterTheWaitersFirstOfItsGroup", () => {
      const order = dispatchOrder(
        [
          project("A", "started", 0),
          project("N", "nothing_ready", 1),
          project("H", "nothing_ready", 9, "high"),
          project("L", "global_cap", 5, "low"),
        ],
        "A",
        NOW,
      );
      expect(order).toEqual(["L", "H", "N", "A"]);
    });

    it("GivenAProjectsPriorityChanged_WhenOrderedAgain_ThenTheNewPriorityIsUsed", () => {
      const projects = [
        project("A", "started", 0),
        project("B", "global_cap", 1),
        project("C", "global_cap", 2),
      ];
      expect(dispatchOrder(projects, "A", NOW)).toEqual(["B", "C", "A"]);
      const changed = projects.map((p) =>
        p.id === "C" ? { ...p, dispatchPriority: "high" as const } : p,
      );
      expect(dispatchOrder(changed, "A", NOW)).toEqual(["C", "B", "A"]);
    });
  });

  it("GivenTheFreeingProjectIsTheOnlyOne_WhenOrdered_ThenItIsWokenAlone", () => {
    expect(dispatchOrder([project("A", "global_cap", 1)], "A", NOW)).toEqual(["A"]);
  });

  it("GivenTheFreeingProjectIsMissingFromTheList_WhenOrdered_ThenItIsStillWokenLast", () => {
    expect(dispatchOrder([project("B", "nothing_ready", 1)], "A", NOW)).toEqual(["B", "A"]);
  });

  /**
   * Two or three projects with endless Ready work share the global cap. Each wake-up starts runs
   * while a slot is free and records its decision as `BuildDispatcher.record` does: a project that
   * started a run gets a fresh `at`; one that only found the cap full keeps its first `at`.
   */
  function simulate(ids: string[], settles: number) {
    let clock = 0;
    const last = new Map<string, LastDispatch | null>(ids.map((id) => [id, null]));
    const inFlight: string[] = []; // oldest first: runs end in the order they started
    const starts: string[] = [];
    const wake = (id: string) => {
      let started = false;
      while (inFlight.length < MAX_ACTIVE_RUNS_GLOBAL) {
        inFlight.push(id);
        starts.push(id);
        started = true;
      }
      const before = last.get(id);
      if (started || before?.decision !== "global_cap") {
        last.set(id, { decision: "global_cap", at: at(clock++) });
      }
    };
    for (const id of ids) wake(id);
    for (let i = 0; i < settles; i++) {
      const freedBy = inFlight.shift()!;
      const projects = ids.map((id) => ({ id, lastDispatch: last.get(id) ?? null }));
      for (const id of dispatchOrder(projects, freedBy, new Date(at(clock)))) wake(id);
    }
    return starts;
  }

  it("GivenTwoProjectsWithReadyWork_WhenSlotsFreeOneByOne_ThenEachFreedSlotGoesToTheOtherProject", () => {
    const starts = simulate(["A", "B"], 16);
    // A filled the cap first; from then on every freed slot went to the project that didn't free it.
    expect(starts.slice(0, MAX_ACTIVE_RUNS_GLOBAL)).toEqual(
      Array(MAX_ACTIVE_RUNS_GLOBAL).fill("A"),
    );
    const after = starts.slice(MAX_ACTIVE_RUNS_GLOBAL);
    expect(after.filter((s) => s === "A")).toHaveLength(8);
    expect(after.filter((s) => s === "B")).toHaveLength(8);
    expect(new Set(after.slice(0, MAX_ACTIVE_RUNS_GLOBAL))).toEqual(new Set(["B"]));
  });

  it("GivenThreeProjectsWaiting_WhenSlotsFree_ThenTheyTakeTurnsLongestWaitingFirst", () => {
    const starts = simulate(["A", "B", "C"], 12).slice(MAX_ACTIVE_RUNS_GLOBAL);
    // A frees the first slots, which alternate B (waiting since before C), then C. Once each holds
    // a run, the project that waited longest takes each freed slot: a round robin, none left out.
    expect(starts.join("")).toBe("BCBCBCBCABCA");
  });
});

describe("wakeAfterRunEnd", () => {
  /** `free` slots are open after the run's end; each dispatched project takes one if any is left. */
  function wire(
    projects: ReturnType<typeof project>[],
    free: number,
    takers = new Set<string>(),
    cap = MAX_ACTIVE_RUNS_GLOBAL,
  ) {
    let active = cap - free;
    const calls: [string, boolean][] = [];
    return {
      calls,
      wake: (freedBy: string) =>
        wakeAfterRunEnd({
          freedBy,
          listProjects: async () => projects,
          now: () => NOW,
          globalActive: async () => active,
          globalCap: async () => cap,
          dispatch: async (id, wakeWaiters) => {
            calls.push([id, wakeWaiters]);
            if (takers.has(id) && active < cap) active++;
          },
        }),
    };
  }

  it("GivenTheCapWasFullBeforeTheEnd_WhenARunEnds_ThenOthersGoFirstAndTheWalkStopsOnceTheSlotIsTaken", async () => {
    const projects = [
      project("A", "started", 0),
      project("B", "global_cap", 1),
      project("C", "nothing_ready", 2),
      project("D", "nothing_ready", 3),
    ];
    const { calls, wake } = wire(projects, 1, new Set(["C"]));
    expect(await wake("A")).toEqual(["B", "C"]);
    // D is never asked: the cap is full again once C took the slot.
    expect(calls).toEqual([
      ["B", false],
      ["C", false],
      ["A", false],
    ]);
  });

  it("GivenTheCapWasNotFullBeforeTheEnd_WhenARunEnds_ThenOnlyTheFreeingProjectIsDispatched", async () => {
    const projects = [project("A", "started", 0), project("B", "nothing_ready", 1)];
    const { calls, wake } = wire(projects, 2);
    expect(await wake("A")).toEqual([]);
    // As any other event: it wakes build waiters on the global cap itself.
    expect(calls).toEqual([["A", true]]);
  });

  it("GivenMoreProjectsThanTheCap_WhenNoneTakesTheSlot_ThenAtMostTheCapAreWoken", async () => {
    const projects = [project("A", "started", 0)];
    for (let i = 0; i < MAX_PROJECTS_WOKEN_PER_RUN_END + 5; i++) {
      projects.push(project(`P${i}`, "nothing_ready", i + 1));
    }
    const { calls, wake } = wire(projects, 1);
    expect(await wake("A")).toHaveLength(MAX_PROJECTS_WOKEN_PER_RUN_END);
    expect(calls.at(-1)).toEqual(["A", false]);
  });

  it("GivenABuildWaiterAndAProjectWithARefineWaiting_WhenASlotFrees_ThenTheBuildWaiterTakesItFirst", async () => {
    // The refine's wait isn't on lastDispatch (its project shows nothing_ready): no guaranteed place.
    const projects = [
      project("A", "started", 0),
      project("R", "nothing_ready", 1),
      project("B", "global_cap", 5),
    ];
    const { calls, wake } = wire(projects, 1, new Set(["B", "R"]));
    expect(await wake("A")).toEqual(["B"]);
    expect(calls.map(([id]) => id)).toEqual(["B", "A"]);
  });

  it("GivenTheHighPriorityWaiterIsAtItsOwnCap_WhenASlotFrees_ThenTheNextProjectInOrderTakesIt", async () => {
    // H's own dispatch starts nothing (its own cap, `project_cap`), so the walk goes on to N.
    const projects = [
      project("A", "started", 0),
      project("N", "global_cap", 1),
      project("H", "global_cap", 2, "high"),
    ];
    const { calls, wake } = wire(projects, 1, new Set(["N"]));
    expect(await wake("A")).toEqual(["H", "N"]);
    expect(calls.map(([id]) => id)).toEqual(["H", "N", "A"]);
  });

  describe("at the cap for unknown quota (AI-722)", () => {
    const projects = () => [project("A", "started", 0), project("B", "global_cap", 1)];

    it("GivenTheUnknownCapWasFullBeforeTheEnd_WhenARunEnds_ThenTheWaiterIsOfferedTheSlotFirst", async () => {
      // 3 in flight after the end, cap 4: the cap was full, so others go first.
      const { calls, wake } = wire(projects(), 1, new Set(["B"]), MAX_ACTIVE_RUNS_QUOTA_UNKNOWN);
      expect(await wake("A")).toEqual(["B"]);
      expect(calls).toEqual([
        ["B", false],
        ["A", false],
      ]);
    });

    it("GivenTwoFreeUnderTheUnknownCap_WhenARunEnds_ThenOnlyTheFreeingProjectIsDispatched", async () => {
      const { calls, wake } = wire(projects(), 2, new Set(["B"]), MAX_ACTIVE_RUNS_QUOTA_UNKNOWN);
      expect(await wake("A")).toEqual([]);
      expect(calls).toEqual([["A", true]]);
    });
  });
});
