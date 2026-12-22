import {
  InMemoryAutopilotLog,
  InMemoryCodeEventLog,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { pendingConfigChange } from "@andy/contracts/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServices } from "./services";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-1041: every Autopilot pass (a deploy, a settings save, a timed check), not only the one
 * after a sweep, decides the pending config proposals that have a recommendation.
 */

const BY = { actor: "user:uid-1" as const, email: "andy@example.com" };

function recommended(projectId: string, verdict: "accept" | "reject" | null) {
  return pendingConfigChange({
    projectId,
    diff: {
      source: "review_findings",
      file: "AGENTS.md",
      kind: "unbounded",
      proposedText: "## Review lesson: unbounded\n\nCap every read.",
      pulls: [{ repo: "o/r", number: 1 }],
      examples: [],
      impact: verdict
        ? {
            problem: "PR reviews flagged it 3 times.",
            pulls: 3,
            pullsWithFindings: 16,
            findings: 3,
            blockingFindings: 0,
            blockingPulls: 0,
            severities: {},
            files: [],
            firstSeen: "2026-12-08T00:00:00.000Z",
            lastSeen: "2026-12-09T00:00:00.000Z",
            tasks: null,
            recommendation: { verdict, why: "Too generic for a rule." },
          }
        : null,
    },
  });
}

async function setup(autopilot: boolean) {
  const tracker = new InMemoryWorkTracker();
  const { id } = await tracker.createProject({ name: "AI", key: "AI", repos: ["o/r"] });
  await tracker.updateProject(id, { autopilot, paused: false });
  const changes = new InMemoryConfigChangeStore();
  const autopilotLog = new InMemoryAutopilotLog();
  const services = createServices({
    projectAccess: ownerOnlyAccess(),
    verifier: { verify: () => Promise.reject(new Error("unused")) },
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    autopilotLog,
    configChanges: changes,
    github: {
      publicUrl: "https://control-plane.example.run.app",
      connections: new InMemoryCodeHostConnectionStore(),
      events: new InMemoryCodeEventLog(),
    },
  });
  return { services, changes, autopilotLog, projectId: id };
}

describe("an Autopilot pass decides recommended config proposals (AI-1041)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenARecommendedRejectPending_WhenASettingsSaveRunsAPass_ThenItIsRejectedAndLogged", async () => {
    const s = await setup(true);
    const reject = recommended(s.projectId, "reject");
    const none = recommended(s.projectId, null);
    await s.changes.createPending(reject, 10);
    await s.changes.createPending(none, 10);

    await s.services.projects.update(s.projectId, { runsAtOnce: 3 }, BY);

    expect((await s.changes.get(reject.id))?.status).toBe("rejected");
    expect((await s.changes.get(none.id))?.status).toBe("pending");
    const actions = (await s.autopilotLog.get(s.projectId))?.actions ?? [];
    expect(actions).toMatchObject([
      { kind: "reject_config_change", subject: { id: reject.id }, undoneAt: null },
    ]);
  });

  it("GivenAutopilotOff_WhenASettingsSaveRunsAPass_ThenNothingIsDecided", async () => {
    const s = await setup(false);
    const reject = recommended(s.projectId, "reject");
    await s.changes.createPending(reject, 10);

    await s.services.projects.update(s.projectId, { runsAtOnce: 3 }, BY);

    expect((await s.changes.get(reject.id))?.status).toBe("pending");
  });
});
