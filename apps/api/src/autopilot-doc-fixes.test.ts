import {
  InMemoryAutopilotLog,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, repo } from "./github/test-app";
import { listNeedsMe } from "./mcp/ticket-status";
import type { ToolDeps } from "./mcp/tool-deps";
import { ownerOnlyAccess } from "./project-access";
import { createServices } from "./services";

/**
 * AI-1415: the apps/api wiring of Autopilot's doc fixes: a pass (here after a settings save) runs
 * the slice, Undo of a `send_doc_fixes` goes to it, and MCP `list_needs_me` says why a row waits.
 */

const BY = { actor: "user:uid-1" as const, email: "andy@example.com" };

async function setup() {
  const tracker = new InMemoryWorkTracker();
  const connections = new InMemoryCodeHostConnectionStore();
  await connections.save({ ...createdApp, connectedAt: "2026-12-01T00:00:00Z" });
  const host = new InMemoryCodeHost([repo()]);
  const { id } = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  await tracker.updateProject(id, { autopilot: true, paused: false });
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
    configChanges: new InMemoryConfigChangeStore(),
    github: {
      publicUrl: "https://control-plane.example.run.app",
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => host,
    },
  });
  const row = async () => {
    const deps = { ...services, ...BY, projectAccess: ownerOnlyAccess() } as unknown as ToolDeps;
    return (await listNeedsMe(deps)).sectionProposals[0];
  };
  return { services, tracker, host, autopilotLog, projectId: id, row };
}

describe("Autopilot's doc fixes through the services (AI-1415)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAnArchitectureReviewFix_WhenASettingsSaveRunsAPass_ThenItIsSentAndUndoLeavesItToAndy", async () => {
    const s = await setup();
    await s.services.sectionEdits.propose(s.projectId, "architecture.data", "Firestore.", "Old");
    expect(await s.row()).toMatchObject({ whyYou: { reason: "next_pass" } });

    await s.services.projects.update(s.projectId, { runsAtOnce: 3 }, BY);

    const [action] = (await s.autopilotLog.get(s.projectId))?.actions ?? [];
    expect(action).toMatchObject({ kind: "send_doc_fixes", undoneAt: null });
    expect(s.host.proposals).toHaveLength(1);
    expect(s.host.proposals[0]?.proposal.branch).toMatch(/^docs\/ai-autopilot-/);
    expect(await s.row()).toMatchObject({ whyYou: { reason: "docs_pr_open" } });

    const number = action!.pullRequest!.number;
    s.host.pullRequests.set(number, {
      pullRequest: {
        number,
        state: "open",
        draft: false,
        title: "x",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: s.host.proposals[0]!.proposal.branch,
        headSha: "h1",
        baseRef: "main",
        url: action!.pullRequest!.url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [{ sha: "h1", author: InMemoryCodeHost.APP_LOGIN }], complete: true },
    });
    await s.services.autopilot!.undo(s.projectId, action!.id, BY.actor);
    expect(s.host.closedWithComment.map((c) => c.number)).toEqual([number]);
    expect(await s.row()).toMatchObject({
      sections: [{ id: "architecture.data" }],
      whyYou: { reason: "undone" },
    });
  });

  it("GivenAProductReviewFix_WhenAPassRuns_ThenTheRowStaysAndysWithTheReason", async () => {
    const s = await setup();
    await s.services.sectionEdits.propose(s.projectId, "product.users", "Runners.", "Old");
    await s.services.projects.update(s.projectId, { runsAtOnce: 3 }, BY);
    expect(s.host.proposals).toEqual([]);
    expect(await s.row()).toMatchObject({ whyYou: { reason: "product_section" } });
  });
});
