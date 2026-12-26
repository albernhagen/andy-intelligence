import type { Project } from "@andy/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hourlySweeps } from "./webhook-bounded";

const step = <T>(_name: string, fn: () => Promise<T>) => fn();

function sweeps() {
  return {
    prs: { maybeSweep: vi.fn(async () => null) },
    fixes: vi.fn(async () => null),
    unowned: { maybeSweep: vi.fn(async () => null), closed: vi.fn(async () => undefined) },
  };
}

const project = (dispatchPriority: Project["dispatchPriority"]) =>
  ({ id: "medi", dispatchPriority }) as Project;

describe("hourlySweeps call budget (AI-1062)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("GivenALowBudget_WhenALowPriorityProjectsDeliveryArrives_ThenItsSweepsWaitAndAreLogged", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const s = sweeps();
    const budget = () => ({ remaining: 1500, limit: 5000 });
    await hourlySweeps(project("low"), step, { ...s, budget });
    expect(s.prs.maybeSweep).not.toHaveBeenCalled();
    expect(s.fixes).not.toHaveBeenCalled();
    expect(s.unowned.maybeSweep).not.toHaveBeenCalled();
    const passes = log.mock.calls.map((c) => JSON.parse(String(c[0])).pass);
    expect(passes).toEqual(["pull request sweep", "fix sweep", "unowned PR sweep"]);
  });

  it("GivenALowBudgetForANormalProjectOrNoReading_WhenADeliveryArrives_ThenTheSweepsRun", async () => {
    const s = sweeps();
    const budget = () => ({ remaining: 1500, limit: 5000 });
    await hourlySweeps(project("normal"), step, { ...s, budget });
    await hourlySweeps(project("low"), step, s);
    expect(s.prs.maybeSweep).toHaveBeenCalledTimes(2);
    expect(s.fixes).toHaveBeenCalledTimes(2);
    expect(s.unowned.maybeSweep).toHaveBeenCalledTimes(2);
  });
});
