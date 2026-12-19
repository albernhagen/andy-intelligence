import {
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { sign } from "@octokit/webhooks-methods";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import type { TokenVerifier } from "../auth";
import { ownerOnlyAccess } from "../project-access";
import { gitHubLimit } from "./call-meter";
import { WEBHOOK_PATH } from "./webhooks";

/** AI-917: near GitHub's hourly limit, webhooks skip the work the next event redoes. */

const SECRET = "test-webhook-secret";
const REPO = "albernhagen/andy-intelligence";
const verifier: TokenVerifier = {
  async verify() {
    throw new Error("no sign-in here");
  },
};

async function setup() {
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ name: "andy-intelligence", key: "AI", repos: [REPO] });
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  const connections = new InMemoryCodeHostConnectionStore();
  await connections.save({
    appId: "1",
    slug: "andy-intelligence",
    clientId: "Iv1",
    owner: "albernhagen",
    privateKey: "PEM",
    webhookSecret: SECRET,
    connectedAt: "2026-11-03T00:00:00.000Z",
  });
  return createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs: new InMemoryRunStore(),
    github: {
      publicUrl: "https://cp.example",
      connections,
      codeHostFor: () => host,
      events: new InMemoryCodeEventLog(),
      now: () => new Date("2026-12-13T16:40:00.000Z"),
    },
  });
}

const payload = {
  action: "opened",
  repository: { full_name: REPO, default_branch: "main" },
  pull_request: {
    number: 31,
    state: "open",
    merged: false,
    draft: false,
    title: "AI-917: GitHub limit",
    head: { ref: "claude/limit", sha: "abc123", repo: { full_name: REPO } },
    base: { ref: "main" },
    html_url: `https://github.com/${REPO}/pull/31`,
  },
};

async function deliver(app: Awaited<ReturnType<typeof setup>>) {
  const body = JSON.stringify(payload);
  return app.request(WEBHOOK_PATH, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
      "x-hub-signature-256": await sign(SECRET, body),
    },
    body,
  });
}

const skipped = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.some((args) => String(args[0]).includes("optional webhook work skipped"));

describe("webhooks near GitHub's limit (AI-917)", () => {
  afterEach(() => {
    gitHubLimit.observe(917, 200, { "x-ratelimit-remaining": "5000", "x-ratelimit-limit": "5000" });
    vi.restoreAllMocks();
  });

  it("GivenUnderATenthOfTheHourLeft_WhenDelivered_ThenOptionalWorkIsSkippedAndTheEventRecorded", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    gitHubLimit.observe(917, 200, { "x-ratelimit-remaining": "100", "x-ratelimit-limit": "5000" });
    const res = await deliver(await setup());
    expect(await res.json()).toEqual({ result: "recorded" });
    expect(skipped(log)).toBe(true);
  });

  it("GivenPlentyLeft_WhenDelivered_ThenNothingIsSkipped", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    gitHubLimit.observe(917, 200, { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" });
    const res = await deliver(await setup());
    expect(await res.json()).toEqual({ result: "recorded" });
    expect(skipped(log)).toBe(false);
  });
});
