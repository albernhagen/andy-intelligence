import {
  InMemoryConfigChangeStore,
  InMemoryQuotaStore,
  InMemoryRoutingConfigStore,
  InMemoryWatchdogQueue,
  type QueuedCheck,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, githubApp } from "./github/test-app";

/**
 * AI-1083 (ADR-0300): a user's settings save, routing save or quota clear answers once it is
 * written. The build-queue tick and Autopilot's pass it wakes are queued, never run inline.
 */

async function setup() {
  const queue = new InMemoryWatchdogQueue();
  const quota = new InMemoryQuotaStore();
  const t = githubApp(
    {},
    {
      quota,
      // Autopilot (and its pass) exists only with a config change log, as in production.
      configChanges: new InMemoryConfigChangeStore(),
      routing: new InMemoryRoutingConfigStore(),
      watchdog: {
        queue,
        publicUrl: PUBLIC_URL,
        invokerEmail: "tasks-invoker@p.iam.gserviceaccount.com",
        verifyInvokerToken: async () => {},
      },
    },
  );
  const a = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const b = await t.tracker.createProject({ name: "MEDI", key: "MEDI", repos: ["o/medi"] });
  const queued = (kind: QueuedCheck["kind"]) =>
    [...queue.queued.values()]
      .filter((c) => c.kind === kind)
      .map((c) => ("projectId" in c ? c.projectId : null));
  return { ...t, queue, quota, a, b, queued };
}

describe("user actions never wait on background work (AI-1083)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenASettingsSave_WhenItTurnsBuildsOn_ThenItsTickAndAutopilotPassAreQueued", async () => {
    const { call, a, queued } = await setup();
    const res = await call(`/api/projects/${a.id}`, {
      method: "PATCH",
      body: JSON.stringify({ buildEnabled: true }),
    });
    expect(res.status).toBe(200);
    expect(queued("dispatch")).toEqual([a.id]);
    expect(queued("autopilot_pass")).toEqual([a.id]);
  });

  it("GivenARoutingConfirm_WhenSaved_ThenAutopilotsPassIsQueued", async () => {
    const { call, a, queued } = await setup();
    const res = await call(`/api/projects/${a.id}/routing/confirm`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(queued("autopilot_pass")).toEqual([a.id]);
  });

  it("GivenAQuotaClear_WhenCleared_ThenEveryProjectsTickIsQueued", async () => {
    const { call, quota, a, b, queued } = await setup();
    const now = Date.now();
    await quota.save([
      {
        provider: "claude-sub",
        window: "5h",
        usedPct: 99,
        resetsAt: new Date(now + 3_600_000).toISOString(),
        source: "test",
        takenAt: new Date(now - 60_000).toISOString(),
        confidence: "high",
      },
    ]);
    const res = await call("/api/quota/clear", { method: "POST" });
    expect(res.status).toBe(200);
    expect(queued("dispatch").sort()).toEqual([a.id, b.id].sort());
  });

  it("GivenAMoveToDone_WhenSaved_ThenItAnswersAndItsFollowUpsAreQueuedThenDelivered", async () => {
    const { call, app, tracker, queue, a, b, queued } = await setup();
    const done = await tracker.createTicket(a.id, { type: "chore", title: "x" }, "andy");
    const waiting = await tracker.createTicket(b.id, { type: "chore", title: "y" }, "andy");
    await tracker.updateTicket(
      b.id,
      waiting.id,
      { fields: { blockedBy: [done.key] }, stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    const listProjects = vi.spyOn(tracker, "listProjects");
    const res = await call(`/api/projects/${a.id}/tickets/${done.id}/stage`, {
      method: "POST",
      body: JSON.stringify({ to: "done", force: true, reason: "test" }),
    });
    expect(res.status).toBe(200);
    // AI-1088: no other project was read while Andy waited.
    expect(listProjects).not.toHaveBeenCalled();
    expect(queued("ticket_closed")).toEqual([a.id]);

    const [check] = queue.takeDue(new Date(Date.now() + 60_000));
    expect(check).toMatchObject({ kind: "ticket_closed", ticketId: done.id, wakeOwn: true });
    const delivered = await app.request(`/projects/${a.id}/tickets/${done.id}/closed/own`, {
      method: "POST",
      headers: { authorization: "Bearer invoker" },
    });
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toEqual({ outcome: "done" });
    // The dependent's project gets its build-queue tick, queued in turn.
    expect(queued("dispatch")).toContain(b.id);
  });
});
