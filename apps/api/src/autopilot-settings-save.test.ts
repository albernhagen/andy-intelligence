import {
  InMemoryAutopilotLog,
  InMemoryCodeEventLog,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { systemReasonOf } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices } from "./services";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-868: a project settings save runs an Autopilot pass, so a task that couldn't start because
 * builds were off starts once they are on. The pass reads the project's own switches: with
 * Autopilot off or the project paused, a save starts nothing.
 */

const BY = { actor: "user:uid-1" as const, email: "andy@example.com" };

async function setup(project: { autopilot: boolean; paused: boolean }) {
  const tracker = new InMemoryWorkTracker();
  const { id } = await tracker.createProject({ name: "AI", key: "AI", repos: ["o/r"] });
  await tracker.updateProject(id, { buildEnabled: false, ...project });
  const ticket = await tracker.createTicket(
    id,
    { type: "feature", title: "Thing", body: "Why.", acceptanceCriteria: ["It works"] },
    BY.actor,
  );
  await tracker.updateTicket(
    id,
    ticket.id,
    {
      stage: { to: "ready", forced: true, reason: null },
      fields: {
        needsAttention: true,
        needsYouReason: {
          ...systemReasonOf(
            "start_failed",
            "Build couldn't start: builds are off.",
            new Date("2026-12-14T10:00:00.000Z"),
            undefined,
            { start: { refusedBy: "builds_off", step: "build" } },
          ),
          startRecorded: true,
        },
      },
    },
    BY.actor,
  );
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
    configChanges: new InMemoryConfigChangeStore(),
    github: {
      publicUrl: "https://control-plane.example.run.app",
      connections: new InMemoryCodeHostConnectionStore(),
      events: new InMemoryCodeEventLog(),
    },
  });
  return { services, tracker, runs, autopilotLog, projectId: id, ticketId: ticket.id };
}

describe("a settings save runs Autopilot's pass (AI-868)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["AutopilotIsOff", { autopilot: false, paused: false }],
    ["TheProjectIsPaused", { autopilot: true, paused: true }],
  ])("Given%s_WhenBuildsAreTurnedOn_ThenNothingStarts", async (_name, project) => {
    const s = await setup(project);
    await s.services.projects.update(s.projectId, { buildEnabled: true }, BY);
    expect(await s.runs.listActive(s.projectId)).toEqual([]);
    expect((await s.autopilotLog.get(s.projectId))?.actions ?? []).toEqual([]);
    expect((await s.tracker.getTicket(s.projectId, s.ticketId))?.needsAttention).toBe(true);
  });

  it("GivenAutopilotIsOn_WhenBuildsAreTurnedOn_ThenItsPassActsOnTheFlag", async () => {
    const s = await setup({ autopilot: true, paused: false });
    await s.services.projects.update(s.projectId, { buildEnabled: true }, BY);
    const actions = (await s.autopilotLog.get(s.projectId))?.actions ?? [];
    expect(actions.map((a) => a.kind)).toEqual(["retry_start"]);
  });
});
