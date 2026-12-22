import { InMemoryWatchdogQueue, type QueuedCheck } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { autopilotPassSoon, dispatchCheckAt, dispatchSoon, queuedSoon } from "./dispatch-soon";

describe("dispatchCheckAt", () => {
  it("is the start of the second after next, so it follows every write in the window", () => {
    expect(dispatchCheckAt(new Date("2026-12-21T10:00:00.000Z"))).toBe("2026-12-21T10:00:01.000Z");
    expect(dispatchCheckAt(new Date("2026-12-21T10:00:00.001Z"))).toBe("2026-12-21T10:00:02.000Z");
    expect(dispatchCheckAt(new Date("2026-12-21T10:00:00.999Z"))).toBe("2026-12-21T10:00:02.000Z");
  });
});

describe("dispatchSoon", () => {
  const at = new Date("2026-12-21T10:00:00.200Z");

  it("queues the tick and doesn't run it inline", async () => {
    const queue = new InMemoryWatchdogQueue();
    const dispatch = vi.fn(async () => null);
    await dispatchSoon(queue, dispatch, () => at)("p1");
    expect(dispatch).not.toHaveBeenCalled();
    expect([...queue.queued.values()]).toEqual([
      { kind: "dispatch", projectId: "p1", at: "2026-12-21T10:00:02.000Z" },
    ]);
  });

  it("queues one tick per project for a burst in the same second", async () => {
    const queue = new InMemoryWatchdogQueue();
    const wake = dispatchSoon(
      queue,
      async () => null,
      () => at,
    );
    await wake("p1");
    await wake("p1");
    await wake("p2");
    expect(
      [...queue.queued.values()].map((c: QueuedCheck) => c.kind === "dispatch" && c.projectId),
    ).toEqual(["p1", "p2"]);
  });

  it("runs inline with no queue", async () => {
    const dispatch = vi.fn(async () => null);
    await dispatchSoon(null, dispatch)("p1");
    expect(dispatch).toHaveBeenCalledWith("p1");
  });

  it("runs inline when queueing fails, so the change isn't left waiting", async () => {
    const queue = new InMemoryWatchdogQueue();
    vi.spyOn(queue, "scheduleCheck").mockRejectedValue(new Error("queue down"));
    const dispatch = vi.fn(async () => null);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await dispatchSoon(queue, dispatch, () => at)("p1");
    expect(dispatch).toHaveBeenCalledWith("p1");
  });
});

describe("autopilotPassSoon (AI-1083)", () => {
  const at = new Date("2026-12-21T10:00:00.200Z");

  it("queues the pass and doesn't run it inline", async () => {
    const queue = new InMemoryWatchdogQueue();
    const pass = vi.fn(async () => []);
    const soon = autopilotPassSoon(queue, pass, () => at);
    await soon("p1");
    await soon("p1");
    expect(pass).not.toHaveBeenCalled();
    expect([...queue.queued.values()]).toEqual([
      { kind: "autopilot_pass", projectId: "p1", at: "2026-12-21T10:00:02.000Z" },
    ]);
  });

  it("runs inline with no queue", async () => {
    const pass = vi.fn(async () => []);
    await autopilotPassSoon(null, pass)("p1");
    expect(pass).toHaveBeenCalledWith("p1");
  });
});

describe("queuedSoon (AI-1088)", () => {
  const check: QueuedCheck = { kind: "baseline", projectId: "p1", at: "2026-12-21T10:00:02.000Z" };

  it("is true once the check is queued, or already was", async () => {
    const queue = new InMemoryWatchdogQueue();
    expect(await queuedSoon(queue, check)).toBe(true);
    expect(await queuedSoon(queue, check)).toBe(true);
    expect(queue.queued.size).toBe(1);
  });

  it("is false with no queue, or when queueing fails, so the caller runs the step inline", async () => {
    expect(await queuedSoon(null, check)).toBe(false);
    const queue = new InMemoryWatchdogQueue();
    vi.spyOn(queue, "scheduleCheck").mockRejectedValue(new Error("queue down"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await queuedSoon(queue, check)).toBe(false);
  });
});
