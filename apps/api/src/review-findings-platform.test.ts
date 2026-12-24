import {
  InMemoryReviewFindingSource,
  InMemoryWorkTracker,
  type ChangedFile,
  type Listing,
} from "@andy/contracts";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "./auth";
import { REVIEW_FINDINGS_PATH, registerReviewFindings } from "./review-findings";

/** AI-684 (ADR-0562): a managed project's platform findings are marked and sent to project AI. */

const MEDI = "someone/medi";
const HEAD = "c".repeat(40);
const onCi = {
  severity: "blocker",
  kind: "unsafe-workflow",
  title: "t",
  file: ".github/workflows/ci.yml",
};
const onOwn = { severity: "blocker", kind: "logic-error", title: "t", file: "src/app.ts" };

async function setup(
  repo = MEDI,
  files: Listing<ChangedFile> | Error = {
    items: [{ path: "src/app.ts", previousPath: null }],
    complete: true,
  },
) {
  const log = new InMemoryReviewFindingSource();
  const tracker = new InMemoryWorkTracker();
  await tracker.createProject({ name: "AI", key: "AI", repos: ["albernhagen/andy-intelligence"] });
  await tracker.createProject({ name: "Medi", key: "MEDI", repos: [MEDI] });
  const listChangedFiles = vi.fn(async () => {
    if (files instanceof Error) throw files;
    return files;
  });
  const platformFeedback = vi.fn(async () => []);
  const app = new Hono<AuthEnv>();
  registerReviewFindings(app, {
    log,
    tracker,
    verify: async () => ({
      repository: repo,
      workflow_ref: `${repo}/.github/workflows/adversarial-review.yml@refs/pull/12/merge`,
    }),
    host: async () => ({ listChangedFiles }),
    platformFeedback,
  });
  const post = (findings: unknown[]) =>
    app.request(REVIEW_FINDINGS_PATH, {
      method: "POST",
      headers: { authorization: "Bearer oidc", "content-type": "application/json" },
      body: JSON.stringify({ headSha: HEAD, findings }),
    });
  const projectId = repo === MEDI ? "medi" : "ai";
  const read = () => log.forPull(projectId, repo, 12);
  return { post, read, listChangedFiles, platformFeedback };
}

describe("POST /review/findings: platform findings (AI-684)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAManagedProjectsFindingOnAnUnchangedPlatformFile_WhenPosted_ThenItIsMarkedAndSentToAi", async () => {
    const s = await setup();
    expect((await s.post([onCi, onOwn])).status).toBe(201);
    const stored = await s.read();
    expect(stored.map((f) => [f.file, f.platform === true])).toEqual([
      [".github/workflows/ci.yml", true],
      ["src/app.ts", false],
    ]);
    expect(s.platformFeedback).toHaveBeenCalledTimes(1);
  });

  it("GivenNoFindingOnAPlatformFile_WhenPosted_ThenThePrsFilesAreNeverRead", async () => {
    const s = await setup();
    await s.post([onOwn]);
    expect(s.listChangedFiles).not.toHaveBeenCalled();
    expect(s.platformFeedback).not.toHaveBeenCalled();
  });

  it("GivenThePlatformsOwnRepo_WhenPosted_ThenNothingIsMarked", async () => {
    const s = await setup("albernhagen/andy-intelligence");
    await s.post([onCi]);
    expect((await s.read())[0]?.platform).toBeUndefined();
    expect(s.listChangedFiles).not.toHaveBeenCalled();
  });

  it("GivenThePrsFilesCantBeRead_WhenPosted_ThenNothingIsMarkedAndTheVerdictIsStillStored", async () => {
    const s = await setup(MEDI, new Error("quota"));
    expect((await s.post([onCi])).status).toBe(201);
    expect((await s.read())[0]?.platform).toBeUndefined();
    expect(s.platformFeedback).not.toHaveBeenCalled();
  });

  it("GivenTheWorkflowClaimsPlatformInItsBody_WhenPosted_ThenTheBodyIsRefused", async () => {
    const s = await setup();
    expect((await s.post([{ ...onOwn, platform: true }])).status).toBe(400);
  });
});
