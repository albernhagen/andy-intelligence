import { InMemoryRunStore, InMemoryWorkTracker } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import type { TokenVerifier } from "./auth";

const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

// AI-778: the Needs-you route lists weekly-review proposals only for projects the caller reads.
describe("needs-you section proposals", () => {
  it("GivenProposalsInAReadableAndAnUnreadableProject_WhenTheInboxIsRead_ThenOnlyTheReadableRowShows", async () => {
    const tracker = new InMemoryWorkTracker();
    const mine = await tracker.createProject({ name: "Mine", key: "MINE" });
    const theirs = await tracker.createProject({ name: "Theirs", key: "THEIRS" });
    const change = {
      sectionId: "product.users" as const,
      path: "docs/product/brief.md#users",
      markdown: "New text",
      source: "review" as const,
      at: "2026-12-14T00:00:00.000Z",
    };
    for (const p of [mine, theirs]) {
      await tracker.updateProject(p.id, { pendingSectionChanges: [change] });
    }
    const app = createApp({
      verifier,
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      projectAccess: { canRead: async (_actor, id) => id !== theirs.id },
    });
    const res = await app.request("/api/needs-you", { headers: { authorization: "Bearer andy" } });
    const body = (await res.json()) as {
      sectionProposals: { projectId: string; sections: { id: string }[] }[];
    };
    expect(body.sectionProposals).toEqual([
      expect.objectContaining({
        projectId: mine.id,
        sections: [{ id: "product.users", reason: null, at: "2026-12-14T00:00:00.000Z" }],
      }),
    ]);
  });
});

// AI-1051: the tickets waiting behind a flagged one are listed only for projects the caller reads.
describe("needs-you waiting behind", () => {
  it("GivenWaitersInAReadableAndAnUnreadableProject_WhenTheInboxIsRead_ThenOnlyTheReadableWaiterShows", async () => {
    const tracker = new InMemoryWorkTracker();
    const mine = await tracker.createProject({ name: "Mine", key: "MINE" });
    const theirs = await tracker.createProject({ name: "Theirs", key: "THEIRS" });
    const flagged = await tracker.createTicket(
      mine.id,
      { type: "feature", title: "Flagged" },
      "system",
    );
    await tracker.updateTicket(
      mine.id,
      flagged.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "verifying_stuck",
            note: "It sat in Verifying.",
            at: new Date().toISOString(),
          },
        },
      },
      "system",
    );
    const waiter = await tracker.createTicket(
      mine.id,
      { type: "feature", title: "Mine waits", blockedBy: [flagged.key] },
      "system",
    );
    await tracker.createTicket(
      theirs.id,
      { type: "feature", title: "Theirs waits", blockedBy: [flagged.key] },
      "system",
    );
    const app = createApp({
      verifier,
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      projectAccess: { canRead: async (_actor, id) => id !== theirs.id },
    });
    const res = await app.request("/api/needs-you", { headers: { authorization: "Bearer andy" } });
    const body = (await res.json()) as { waitingBehind: Record<string, unknown[]> };
    expect(body.waitingBehind).toEqual({
      [flagged.id]: [{ ticketId: waiter.id, projectId: mine.id }],
    });
  });
});
