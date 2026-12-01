import { InMemoryCodeHost, type CodeHostEvent, type PullRequest } from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { BASELINE_CLI } from "./onboarding";
import { CLI_PIN_FILE, SOURCE_REPO, cliPin, tagReleaseOnMerge } from "./release-tags";

const REPO = "albernhagen/andy-intelligence";
const SHA = "a".repeat(40);
const PIN = (repo = REPO, tag = "v1.4.0") =>
  `// x\nexport const BASELINE_CLI = "npx -y github:${repo}#${tag}";\n`;

const pr = (overrides: Partial<PullRequest> = {}): PullRequest => ({
  number: 9,
  state: "merged",
  draft: false,
  title: "AI-1: bump",
  bodyFirstLine: "",
  fromFork: false,
  intoDefaultBranch: true,
  headRef: "AI-1/bump",
  headSha: "b".repeat(40),
  baseRef: "main",
  url: `https://github.com/${REPO}/pull/9`,
  mergeSha: SHA,
  ...overrides,
});

const event = (
  overrides: Partial<PullRequest> = {},
  { action = "closed", repo = REPO } = {},
): CodeHostEvent => ({
  kind: "pull_request",
  deliveryId: "d-1",
  projectId: "ai",
  repo,
  action,
  receivedAt: "2026-12-01T00:00:00.000Z",
  pullRequest: pr(overrides),
});

describe("cliPin", () => {
  it("GivenThisBuildsPin_WhenParsed_ThenSourceRepoIsTheCliRepo", () => {
    expect(SOURCE_REPO).toBe(REPO);
    expect(cliPin(`export const BASELINE_CLI = "${BASELINE_CLI}";`)?.tag).toMatch(/^v\d/);
  });

  it("GivenMalformedPins_WhenParsed_ThenNull", () => {
    expect(cliPin(PIN(REPO, "main"))).toBeNull();
    expect(cliPin(PIN(REPO, "v1.2"))).toBeNull();
    expect(cliPin("const BASELINE_CLI = 1;")).toBeNull();
  });
});

describe("tagReleaseOnMerge", () => {
  let host: InMemoryCodeHost;

  beforeEach(() => {
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.files.set(CLI_PIN_FILE, PIN());
  });

  it("GivenAMergeWithANewPin_WhenTagged_ThenTagCreatedAtTheMergeCommit", async () => {
    expect(await tagReleaseOnMerge(host, event())).toEqual({
      result: "created",
      tag: "v1.4.0",
      sha: SHA,
    });
    expect(host.tags.get(`${REPO}#v1.4.0`)).toBe(SHA);
  });

  it("GivenTheTagExistsOnMain_WhenTaggedAgain_ThenExistsAndNotMoved", async () => {
    await tagReleaseOnMerge(host, event());
    const again = await tagReleaseOnMerge(host, event({ mergeSha: "c".repeat(40) }));
    expect(again).toEqual({ result: "exists", tag: "v1.4.0", sha: SHA });
    expect(host.tags.get(`${REPO}#v1.4.0`)).toBe(SHA);
  });

  it("GivenTheTagExistsOffMain_WhenMerged_ThenOffMainAndNotMoved", async () => {
    // R-AI-416: a tag made ahead of the bump on an unmerged commit is reported, never trusted.
    const stray = "e".repeat(40);
    host.tags.set(`${REPO}#v1.4.0`, stray);
    host.behindDefault.add(SHA);
    expect(await tagReleaseOnMerge(host, event())).toEqual({
      result: "off-main",
      tag: "v1.4.0",
      sha: stray,
    });
    expect(host.tags.get(`${REPO}#v1.4.0`)).toBe(stray);
  });

  it("GivenNotAMergeIntoMain_WhenTagged_ThenSkipped", async () => {
    const skip = { result: "skipped", reason: "not-a-merge" };
    expect(await tagReleaseOnMerge(host, event({}, { action: "opened" }))).toEqual(skip);
    expect(await tagReleaseOnMerge(host, event({ state: "closed" }))).toEqual(skip);
    expect(await tagReleaseOnMerge(host, event({ intoDefaultBranch: false }))).toEqual(skip);
    expect(await tagReleaseOnMerge(host, event({ mergeSha: undefined }))).toEqual(skip);
    expect(host.tags.size).toBe(0);
  });

  it("GivenAManagedRepo_WhenMerged_ThenSkipped", async () => {
    const out = await tagReleaseOnMerge(host, event({}, { repo: "albernhagen/medi" }));
    expect(out).toEqual({ result: "skipped", reason: "not-source" });
  });

  it("GivenNoOrForeignPin_WhenMerged_ThenSkipped", async () => {
    host.files.set(CLI_PIN_FILE, PIN("someone/else"));
    expect(await tagReleaseOnMerge(host, event())).toEqual({
      result: "skipped",
      reason: "pin-elsewhere",
    });
    host.files.delete(CLI_PIN_FILE);
    expect(await tagReleaseOnMerge(host, event())).toEqual({
      result: "skipped",
      reason: "no-pin",
    });
  });
});
