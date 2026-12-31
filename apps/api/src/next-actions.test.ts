import {
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  NextActions,
} from "@andy/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { hashToken, newToken } from "./mcp/tokens";
import type { MergeHold } from "@andy/domain";
import { checksUrlOf, NextActionsReader } from "./next-actions";
import { ownerOnlyAccess } from "./project-access";

const PUBLIC_URL = "https://control-plane.example.run.app";
const RESOURCE = `${PUBLIC_URL}/mcp`;

const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

describe("next actions over API and MCP (AI-445)", () => {
  /** The test tracker reports each epic's milestone, as roadmap.test.ts does. */
  const milestoneOfKey = new Map<string, string>();
  let tracker: InMemoryWorkTracker;
  let grants: InMemoryOAuthGrantStore;
  let milestones: InMemoryMilestoneStore;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    milestoneOfKey.clear();
    const raw = new InMemoryWorkTracker();
    tracker = new Proxy(raw, {
      get(target, prop, receiver) {
        if (prop === "listTickets") {
          return async (...args: Parameters<InMemoryWorkTracker["listTickets"]>) =>
            (await target.listTickets(...args)).map((t) => ({
              ...t,
              milestoneId: milestoneOfKey.get(t.key) ?? null,
            }));
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    grants = new InMemoryOAuthGrantStore();
    milestones = new InMemoryMilestoneStore();
    app = createApp({
      verifier,
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      milestones,
      projectAccess: ownerOnlyAccess(),
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    });
    await tracker.createProject({ name: "Web", key: "WEB" });
  });

  const get = async (path: string, token = "andy") => {
    const res = await app.request(path, { headers: { authorization: `Bearer ${token}` } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };

  const mcp = async (args: Record<string, unknown>) => {
    const token = newToken();
    await grants.put(hashToken(token), {
      kind: "access",
      clientId: "https://claude.ai/oauth/mcp-client-metadata",
      email: "andy@example.com",
      uid: "andy",
      resource: RESOURCE,
      scope: "",
      redirectUri: null,
      codeChallenge: null,
      expiresAt: "2999-01-01T00:00:00.000Z",
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (input, init) =>
          app.fetch(input instanceof Request ? input : new Request(input, init)),
      }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return (await client.callTool({ name: "next_actions", arguments: args })) as any;
  };

  const kinds = (json: { actions: { kind: string }[] }) => json.actions.map((a) => a.kind);

  it("GivenANewProject_WhenRead_ThenTheNextSetupStep", async () => {
    const { status, json } = await get("/api/projects/web/next-actions");
    expect(status).toBe(200);
    expect(NextActions.parse(json)).toEqual(json);
    expect(kinds(json)).toEqual(["setup"]);
    expect(json.actions[0]).toMatchObject({ href: "/p/web/setup", linkLabel: "Open setup" });
  });

  it("GivenAnApprovedMilestoneWithAnEmptyEpic_WhenRead_ThenDraftItsTickets", async () => {
    await milestones.create({
      id: "m1",
      projectId: "web",
      name: "M1",
      outcome: "M1 works",
      order: 1,
      status: "approved",
      createdAt: "2026-11-21T00:00:00.000Z",
      updatedAt: "2026-11-21T00:00:00.000Z",
    });
    const epic = await tracker.createTicket("web", { title: "Sign in", type: "epic" }, "andy");
    milestoneOfKey.set(epic.key, "m1");
    const { json } = await get("/api/projects/web/next-actions");
    // AI-539 with AI-546: a new project auto-plans, so its epic to break down is no inbox row
    // and the needs-you count leaves it out (auto-plan drafts it).
    expect(kinds(json)).toEqual(["setup", "break_down"]);
    expect(json.actions[1]).toMatchObject({
      title: `Draft tickets for ${epic.key}: Sign in`,
      href: `/p/web/t/${epic.key}`,
    });
  });

  it("GivenStoriesWaitingAndBlocked_WhenRead_ThenNeedsYouAndBlockedAndNoSetup", async () => {
    // Stories and no approved milestone: a project from before the setup path, so no setup action.
    const epic = await tracker.createTicket("web", { title: "Epic", type: "epic" }, "andy");
    const a = await tracker.createTicket("web", { title: "A", parentId: epic.id }, "andy");
    await tracker.createTicket(
      "web",
      { title: "B", parentId: epic.id, blockedBy: [a.key] },
      "andy",
    );
    // AI-542: blocked outside any epic still counts, as on the board's Blocked chip.
    await tracker.createTicket("web", { title: "C", blockedBy: [a.key] }, "andy");
    await tracker.createTicket("web", { title: "Ask", needsAttention: true }, "andy");
    const done = await tracker.createTicket("web", { title: "Old", needsAttention: true }, "andy");
    await tracker.updateTicket(
      "web",
      done.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    const { json } = await get("/api/projects/web/next-actions");
    expect(kinds(json)).toEqual(["needs_you", "blocked"]);
    expect(json.actions[0].title).toBe("Act on 1 item waiting on you");
    expect(json.actions[1]).toMatchObject({
      title: "2 tickets are blocked by another ticket",
      href: "/p/web?view=blocked",
    });
  });

  /** Onboarding with only its last step left. */
  const STEPS = [
    "repo_app",
    "baseline_pr",
    "repo_settings",
    "deploy_env",
    "terraform_environments",
    "reusable_workflows",
    "reviewer_token",
    "agent_environment",
    "model_routing",
    "proving_refine",
    "builds_on",
  ].map((key) => ({ key, label: key, status: key === "builds_on" ? "not_yet" : "done" }));

  /** The reader over stubs, counting the setup reads. */
  const stubbed = (
    over: { onboarding?: () => never; roadmap?: () => never; holds?: MergeHold[] } = {},
  ) => {
    const calls = { brief: 0, onboarding: 0 };
    const reader = new NextActionsReader(
      tracker,
      {
        tickets: async (id) =>
          (await tracker.listTickets(id)).map((t) => ({
            ...t,
            summary: { worker: "agent", openQuestions: 0 },
          })) as never,
      },
      {
        status: async () => {
          calls.brief += 1;
          return { readable: false } as never;
        },
      },
      {
        read: async () => {
          calls.onboarding += 1;
          return (over.onboarding ?? (() => ({ steps: STEPS }) as never))();
        },
      },
      {
        project: async () =>
          // An approved milestone, so the setup path is read even when the project has a story.
          (
            over.roadmap ??
            (() =>
              ({
                projectId: "web",
                milestones: [{ status: "approved", done: false, epicKeys: [] }],
                epics: [],
              }) as never)
          )(),
      },
      { forRepos: async () => over.holds ?? [] },
    );
    return { reader, calls };
  };
  const down = () => {
    throw new Error("down");
  };

  it("GivenAFailingSetupRead_WhenRead_ThenTheOtherActionsStillShow", async () => {
    await tracker.createTicket("web", { title: "Ask", needsAttention: true }, "andy");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const read = await stubbed({ onboarding: down }).reader.read("web", "andy");
    expect(read.actions.map((a) => a.kind)).toEqual(["needs_you"]);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("GivenMergesHeldForARedMain_WhenRead_ThenOnlyThoseHeldPastTheCapShowWithTheirChecks", async () => {
    const hold = (repo: string, raised: boolean): MergeHold => ({
      repo,
      since: "2026-12-03T15:00:00.000Z",
      checks: ["check"],
      waiting: 1,
      raised,
      sha: "abc1234",
    });
    const read = await stubbed({
      holds: [hold("o/long", true), hold("o/brief", false)],
    }).reader.read("web", "andy");
    const red = read.actions.filter((a) => a.kind === "main_red");
    expect(red.map((a) => a.href)).toEqual(["https://github.com/o/long/commit/abc1234"]);
    expect(NextActions.parse(read)).toEqual(read);
  });

  it("GivenNoKnownTip_WhenItsChecksAreLinked_ThenTheRepoActionsPage", () => {
    expect(checksUrlOf("o/r", null)).toBe("https://github.com/o/r/actions");
    expect(checksUrlOf("o/r", "not a sha")).toBe("https://github.com/o/r/actions");
  });

  it("GivenAFailingRoadmapRead_WhenRead_ThenTheOtherActionsStillShow", async () => {
    await tracker.createTicket("web", { title: "Ask", needsAttention: true }, "andy");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const read = await stubbed({ roadmap: down }).reader.read("web", "andy");
    // Unread milestones: the setup path can't tell it is past planning, so it isn't read.
    expect(read.actions.map((a) => a.kind)).toEqual(["needs_you"]);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("GivenSomeoneWhoIsNotTheOwner_WhenRead_ThenNoSetupActionAndNoSetupReads", async () => {
    // A new project: the owner gets its setup step; an agent or another reader never does.
    for (const actor of ["agent:run-1", "member:someone"] as const) {
      const { reader, calls } = stubbed();
      const read = await reader.read("web", actor);
      expect(read.actions.map((a) => a.kind)).toEqual([]);
      expect(calls).toEqual({ brief: 0, onboarding: 0 });
    }
    const owner = stubbed();
    expect((await owner.reader.read("web", "andy")).actions.map((a) => a.kind)).toEqual(["setup"]);
    expect(owner.calls).toEqual({ brief: 1, onboarding: 1 });
  });

  it("GivenArchivedClosedAndEpicTickets_WhenRead_ThenOnlyOpenTicketsCount", async () => {
    await tracker.createTicket("web", { title: "Epic", type: "epic" }, "andy");
    const gone = await tracker.createTicket("web", { title: "Gone", needsAttention: true }, "andy");
    await tracker.updateTicket("web", gone.id, { fields: { archived: true } }, "andy");
    // Only an epic and an archived ticket: still no stories, so the owner's setup step shows.
    const read = await stubbed().reader.read("web", "andy");
    expect(read.actions.map((a) => a.kind)).toEqual(["setup"]);
  });

  it("GivenAnUnknownProjectOrNoToken_WhenRead_Then404Or401", async () => {
    expect((await get("/api/projects/nope/next-actions")).status).toBe(404);
    expect((await get("/api/projects/web/next-actions", "bad")).status).toBe(401);
  });

  it("GivenAProject_WhenMcpNextActionsIsCalled_ThenTheSameListAsTheApi", async () => {
    await tracker.createTicket("web", { title: "Ask", needsAttention: true }, "andy");
    const api = await get("/api/projects/web/next-actions");
    expect((await mcp({ project: "web" })).structuredContent).toEqual(api.json);
  });
});
