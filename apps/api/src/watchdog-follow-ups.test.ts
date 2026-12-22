import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "./auth";
import { registerRunWatchdog } from "./watchdog";

/** AI-1088: the queued parts of a create, a held accept and a close, delivered by the queue. */
describe("follow-up routes (AI-1088)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));

  function setup() {
    const app = new Hono<AuthEnv>();
    const finishRegistered = vi.fn(async () => "opened" as const);
    const finishHeldAccept = vi.fn(async () => "started" as const);
    const finishClosed = vi.fn(async () => "done" as const);
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      projects: { finishRegistered },
      tickets: { finishHeldAccept, finishClosed },
    });
    const call = (path: string, token: string | null = "invoker") =>
      app.request(path, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, finishRegistered, finishHeldAccept, finishClosed };
  }

  it("GivenTheInvokersToken_WhenABaselineCheckArrives_ThenTheProjectsBaselinePrsOpen", async () => {
    const { call, finishRegistered } = setup();
    const res = await call("/projects/ai/baseline");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "opened" });
    expect(finishRegistered).toHaveBeenCalledWith("ai");
  });

  it("GivenTheInvokersToken_WhenAHeldAcceptArrives_ThenTheRepairRefineStartsForTheTicket", async () => {
    const { call, finishHeldAccept } = setup();
    const res = await call("/projects/ai/tickets/t1/held-accept");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "started" });
    expect(finishHeldAccept).toHaveBeenCalledWith("ai", "t1");
  });

  it("GivenAnActorInTheHeldAcceptPath_WhenCalled_ThenNoRouteTakesIt", async () => {
    const { call, finishHeldAccept } = setup();
    expect((await call("/projects/ai/tickets/t1/held-accept/andy")).status).toBe(404);
    expect(finishHeldAccept).not.toHaveBeenCalled();
  });

  it("GivenTheInvokersToken_WhenATicketClosedCheckArrives_ThenItsFollowUpsRunWithItsWake", async () => {
    const { call, finishClosed } = setup();
    expect((await call("/projects/ai/tickets/t1/closed/own")).status).toBe(200);
    expect((await call("/projects/ai/tickets/t1/closed/others")).status).toBe(200);
    expect(finishClosed.mock.calls).toEqual([
      ["ai", "t1", true],
      ["ai", "t1", false],
    ]);
  });

  it("GivenNoOrAWrongToken_WhenCalled_ThenNothingRuns", async () => {
    const { call, finishRegistered, finishHeldAccept, finishClosed } = setup();
    expect((await call("/projects/ai/baseline", null)).status).toBe(401);
    expect((await call("/projects/ai/tickets/t1/held-accept", "andy")).status).toBe(401);
    expect((await call("/projects/ai/tickets/t1/closed/own", null)).status).toBe(401);
    expect(finishRegistered).not.toHaveBeenCalled();
    expect(finishHeldAccept).not.toHaveBeenCalled();
    expect(finishClosed).not.toHaveBeenCalled();
  });

  it("GivenABadPath_WhenCalledWithTheToken_ThenNotFoundAndNothingRuns", async () => {
    const { call, finishRegistered, finishHeldAccept, finishClosed } = setup();
    expect((await call("/projects/a.b/baseline")).status).toBe(404);
    expect((await call("/projects/ai/tickets/t.1/held-accept")).status).toBe(404);
    expect((await call("/projects/ai/tickets/t1/closed/all")).status).toBe(404);
    expect(finishRegistered).not.toHaveBeenCalled();
    expect(finishHeldAccept).not.toHaveBeenCalled();
    expect(finishClosed).not.toHaveBeenCalled();
  });
});
