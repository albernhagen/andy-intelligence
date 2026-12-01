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
import { NextActionsReader } from "./next-actions";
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
    expect(kinds(json)).toEqual(["setup", "break_down"]);
    expect(json.actions[1]).toMatchObject({
      title: `Draft tickets for ${epic.key}: Sign in`,
      href: `/p/web/t/${epic.key}`,
    });
  });

  it("GivenStoriesWaitingAndBlocked_WhenRead_ThenNeedsYouAndBlockedAndNoSetup", async () => {
    // Stories and no plan: a project from before the setup path, so no setup action.
    const epic = await tracker.createTicket("web", { title: "Epic", type: "epic" }, "andy");
    const a = await tracker.createTicket("web", { title: "A", parentId: epic.id }, "andy");
    await tracker.createTicket(
      "web",
      { title: "B", parentId: epic.id, blockedBy: [a.key] },
      "andy",
    );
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
    expect(json.actions[0].title).toBe("Answer 1 ticket waiting on you");
    expect(json.actions[1].title).toBe("1 ticket is blocked by another ticket");
  });

  it("GivenAFailingSetupRead_WhenRead_ThenTheOtherActionsStillShow", async () => {
    await tracker.createTicket("web", { title: "Ask", needsAttention: true }, "andy");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reader = new NextActionsReader(
      tracker,
      // A plan, so the setup path is read although the project has a story.
      { get: async () => ({ status: "approved" }) as never },
      { status: async () => ({ readable: false }) as never },
      {
        read: async () => {
          throw new Error("code host down");
        },
      },
      { project: async () => ({ projectId: "web", milestones: [], epics: [] }) as never },
    );
    const read = await reader.read("web", "andy");
    expect(read.actions.map((a) => a.kind)).toEqual(["needs_you"]);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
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
