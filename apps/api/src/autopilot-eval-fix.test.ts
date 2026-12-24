import {
  InMemoryAutopilotLog,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  type TaskEvalRun,
} from "@andy/contracts";
import { TaskEvalService, type WeeklyRegressionFiler } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices } from "./services";
import { REPO, createdApp, repo } from "./github/test-app";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-1181: the apps/api wiring of Autopilot's eval fix: the weekly filer's `filed` hook runs a
 * pass, the pass runs the eval slice, and Undo of an `eval_fix_build` goes to that slice.
 */

const BY = { actor: "user:uid-1" as const, email: "andy@example.com" };

const evalRun = (id: string) =>
  ({
    id,
    weekly: true,
    harnessSha: null,
    cases: [],
    verdict: { state: "failed", reasons: ["The pass rate fell."] },
  }) as unknown as TaskEvalRun;

async function setup(autopilot: boolean) {
  let filer: WeeklyRegressionFiler | null = null;
  const capture = vi.spyOn(TaskEvalService.prototype, "setRegressionFiler");
  capture.mockImplementation((f) => {
    filer = f;
  });
  const tracker = new InMemoryWorkTracker();
  const connections = new InMemoryCodeHostConnectionStore();
  await connections.save({ ...createdApp, connectedAt: "2026-12-01T00:00:00Z" });
  const host = new InMemoryCodeHost([repo()]);
  // The platform's project: the filer files its tickets there.
  const { id } = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  await tracker.updateProject(id, { autopilot, paused: false, buildEnabled: true });
  const runs = new InMemoryRunStore();
  const autopilotLog = new InMemoryAutopilotLog();
  const services = createServices({
    projectAccess: ownerOnlyAccess(),
    verifier: { verify: () => Promise.reject(new Error("unused")) },
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs,
    autopilotLog,
    taskEvals: new InMemoryTaskEvalStore(),
    configChanges: new InMemoryConfigChangeStore(),
    github: {
      publicUrl: "https://control-plane.example.run.app",
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => host,
    },
  });
  capture.mockRestore();
  const file = async () => {
    if (!filer) throw new Error("no regression filer wired");
    await filer(evalRun("w2"), evalRun("w1"));
    const [ticket] = await tracker.listTickets(id);
    return ticket!;
  };
  return { services, tracker, runs, autopilotLog, projectId: id, file };
}

describe("Autopilot's eval fix through the services (AI-1181)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAutopilotOn_WhenAScoreDropIsFiled_ThenItsPassStartsTheFixBuildAndUndoPutsTheFlagBack", async () => {
    const s = await setup(true);
    expect(s.projectId).toBe("ai");
    const ticket = await s.file();

    const actions = (await s.autopilotLog.get(s.projectId))?.actions ?? [];
    expect(actions).toMatchObject([
      { kind: "eval_fix_build", subject: { type: "ticket", id: ticket.id }, undoneAt: null },
    ]);
    expect(await s.runs.listActive(s.projectId)).toHaveLength(1);

    await s.services.autopilot!.undo(s.projectId, actions[0]!.id, BY.actor);
    expect(await s.runs.listActive(s.projectId)).toEqual([]);
    const after = await s.tracker.getTicket(s.projectId, ticket.id);
    expect(after).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "eval_regressed" },
    });
    expect((await s.autopilotLog.get(s.projectId))?.actions[0]?.undoneAt).not.toBeNull();
  });

  it("GivenAutopilotOff_WhenAScoreDropIsFiled_ThenTheTicketWaitsForAndy", async () => {
    const s = await setup(false);
    const ticket = await s.file();
    expect((await s.autopilotLog.get(s.projectId))?.actions ?? []).toEqual([]);
    expect(await s.runs.listActive(s.projectId)).toEqual([]);
    expect(ticket).toMatchObject({
      stage: "ready",
      needsAttention: true,
      needsYouReason: { cause: "eval_regressed" },
    });
  });
});
