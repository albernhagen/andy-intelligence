import { InMemoryLiveSignals, InMemoryRunStore, InMemoryWorkTracker } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { parseAllowList, type TokenVerifier } from "./auth";
import { ownerOnlyAccess } from "./project-access";

const verifier: TokenVerifier = {
  async verify(token) {
    const emails: Record<string, string> = { andy: "Andy@Example.com", stranger: "x@example.com" };
    const email = emails[token];
    if (!email) throw new Error("bad token");
    return { uid: token, email, emailVerified: true };
  },
};

function setup() {
  const liveSignals = new InMemoryLiveSignals();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker: new InMemoryWorkTracker(),
    runs: new InMemoryRunStore(),
    liveSignals,
  });
  const get = (token: string) =>
    app.request("/api/me", { headers: { authorization: `Bearer ${token}` } });
  return { liveSignals, get };
}

describe("live signal readers (AI-841)", () => {
  it("GivenAnAllowListedUser_WhenTheySignIn_ThenExistingSignalsListTheirUid", async () => {
    const { liveSignals, get } = setup();
    await liveSignals.publish("ai");
    expect((await get("andy")).status).toBe(200);
    expect(await liveSignals.get("ai")).toEqual({ version: 1, readers: ["andy"] });
  });

  it("GivenAUserOffTheAllowList_WhenTheyCall_ThenNeverAReader", async () => {
    const { liveSignals, get } = setup();
    await liveSignals.publish("ai");
    expect((await get("stranger")).status).toBe(403);
    expect(await liveSignals.get("ai")).toEqual({ version: 1, readers: [] });
  });
});
