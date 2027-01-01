import type { ChangedFile } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { decideGate, protectedFiles, type GateFacts } from "./gate";
import { ACCESS_UNKNOWN, judgeAccess, reviewedAccess } from "./gate-access";
import { mergeVerdict, type MergeFacts } from "./merge-verdict";
import { prWaitOf } from "./pr-wait";

const { evaluate } = (await import(
  new URL("../../../scripts/review-gate.mjs", import.meta.url).href
)) as { evaluate: (review: object) => { body: string } };

const SHA = "a".repeat(40);
const file = (path: string, previousPath: string | null = null): ChangedFile => ({
  path,
  previousPath,
});
/** The comment the review check writes, by the code that writes it. */
const comment = (access: unknown, over: object = {}): string =>
  evaluate({
    role: "security",
    mode: "review",
    accepted: false,
    sha: SHA,
    findings: JSON.stringify({ summary: "ok", findings: [], access }),
    ...over,
  }).body;
const SAME = comment({ wider: false, why: "" });
const WIDER = comment({ wider: true, why: "Build tasks can read the deploy key." });
const TOKEN = "apps/api/src/github/token.ts";

describe("reviewedAccess (AI-1506, ADR-0748)", () => {
  it("GivenTheReviewsOwnComment_WhenRead_ThenItsAnswerIsFound", () => {
    expect(reviewedAccess(SAME, SHA)).toEqual({ wider: false, why: "" });
    expect(reviewedAccess(WIDER, SHA)).toEqual({
      wider: true,
      why: "Build tasks can read the deploy key.",
    });
    const packages = { lookedUp: 1, direct: ["zod"], notChecked: [] };
    expect(reviewedAccess(comment({ wider: false }, { packages }), SHA)?.wider).toBe(false);
  });

  it.each([
    ["another commit's", SAME.replace(SHA, "b".repeat(40))],
    ["another review's", SAME.replace("<!-- security-review -->", "<!-- adversarial-review -->")],
    ["one with no answer", comment(undefined)],
    ["one that names it below the verdict", `${comment(undefined)}\n<!-- access: same -->`],
    ["an unknown answer", SAME.replace("access: same", "access: none")],
  ])("GivenAComment_%s_WhenRead_ThenThereIsNoAnswer", (_, text) => {
    expect(reviewedAccess(text, SHA)).toBeNull();
  });
});

describe("judgeAccess (AI-1506, ADR-0748)", () => {
  const judge = async (
    files: ChangedFile[],
    text: string | null | Error,
    /** The kept review's text; undefined: the PR's own workflows review it. */
    fromMain?: string | null,
  ) => {
    const reviewComment = vi.fn(async () => {
      if (text instanceof Error) throw text;
      return text;
    });
    const ledger = vi.fn(async () =>
      fromMain === undefined ? null : { passed: true, text: fromMain },
    );
    const pr = { number: 7, headSha: SHA };
    const verdict = await judgeAccess({ reviewComment }, ledger, {
      repo: "acme/app",
      pr,
      files,
    });
    return { verdict, reviewComment, ledger };
  };

  it("GivenNoAccessFile_WhenJudged_ThenItIsClearedAndNothingIsRead", async () => {
    const { verdict, reviewComment, ledger } = await judge([file("apps/web/src/App.tsx")], null);
    expect(verdict).toEqual({ cleared: true, note: null });
    expect(reviewComment).not.toHaveBeenCalled();
    expect(ledger).not.toHaveBeenCalled();
  });

  it.each([
    "apps/api/src/auth.ts",
    "apps/api/src/firebase.ts",
    "apps/api/src/project-access.ts",
    TOKEN,
    "apps/api/src/github/webhooks.ts",
    "apps/api/src/mcp/oauth.ts",
    "apps/api/src/mcp/tokens.ts",
    "apps/api/src/mcp/endpoint.ts",
    "packages/domain/src/run-gate.ts",
    "scripts/executor-publish.mjs",
    "platform/executor/profile.json",
  ])("GivenAnAccessFile_%s_WhenJudged_ThenTheReviewDecides", async (path) => {
    expect((await judge([file(path)], SAME)).verdict).toEqual({ cleared: true, note: null });
    expect((await judge([file(path)], WIDER)).verdict).toEqual({
      cleared: false,
      note: "it widens access: Build tasks can read the deploy key",
    });
    expect((await judge([file(path)], null)).verdict).toEqual(ACCESS_UNKNOWN);
    expect((await judge([file(path)], new Error("down"))).verdict).toEqual(ACCESS_UNKNOWN);
  });

  it("GivenAFileRenamedOutOfTheList_WhenJudged_ThenItsOldNameCounts", async () => {
    const { verdict } = await judge([file("apps/api/src/x.ts", TOKEN)], WIDER);
    expect(verdict.cleared).toBe(false);
  });

  it("GivenAPrThatCouldWriteItsOwnComment_WhenJudged_ThenOnlyTheReviewStartedFromMainCounts", async () => {
    const files = [file(TOKEN), file(".github/workflows/ci.yml")];
    // With no kept review, and in a repo whose PRs are never reviewed from main.
    for (const kept of [null, undefined]) {
      const own = await judge(files, SAME, kept);
      expect(own.verdict).toEqual(ACCESS_UNKNOWN);
      expect(own.reviewComment).not.toHaveBeenCalled();
    }
    // AI-1518: a PR that dropped its workflow change is still reviewed from main.
    const dropped = await judge([file(TOKEN)], SAME, null);
    expect(dropped.verdict).toEqual(ACCESS_UNKNOWN);
    expect(dropped.reviewComment).not.toHaveBeenCalled();
    expect((await judge(files, null, SAME)).verdict.cleared).toBe(true);
    expect((await judge(files, SAME, WIDER)).verdict.cleared).toBe(false);
  });

  it("GivenALongSentence_WhenJudged_ThenItIsCutToFitABoardCard", async () => {
    const long = `<!-- security-review -->\n<!-- reviewed-sha: ${SHA} -->\n<!-- access-wider: ${"x".repeat(400)} -->`;
    expect((await judge([file(TOKEN)], long)).verdict.note?.length).toBeLessThan(230);
  });
});

describe("what an access change does to a merge (AI-1506, ADR-0748)", () => {
  const files = { items: [file(TOKEN)], complete: true };
  const merge = (over: Partial<MergeFacts> = {}): MergeFacts => ({
    gateClean: true,
    files,
    labels: [],
    acceptedHead: false,
    upToDate: true,
    conflicts: false,
    openFindings: 0,
    readyForReview: true,
    mainChecks: { state: "passed", failing: [] },
    headPassesMainRed: false,
    ...over,
  });
  const widens = { cleared: false, note: "it widens access: x" };
  const cleared = { cleared: true, note: null };

  it.each([true, false])("GivenAutopilot %s_WhenJudged_ThenOnlyAClearedPrMerges", (autopilot) => {
    expect(mergeVerdict(merge({ autopilot, access: cleared }), "all-clean").verdict).toBe("merge");
    expect(mergeVerdict(merge({ autopilot, access: widens }), "all-clean")).toMatchObject({
      verdict: "wait",
      reasons: ["kept_path"],
      keptFiles: [TOKEN],
      keptWhy: ["it widens access: x"],
    });
    expect(mergeVerdict(merge({ autopilot }), "all-clean").keptWhy).toEqual([ACCESS_UNKNOWN.note]);
  });

  it("GivenAClearedPrThatAlsoChangesAnOwnerMergeFile_WhenJudged_ThenItStillWaits", () => {
    const items = [file(TOKEN), file("packages/domain/src/gate.ts")];
    const v = mergeVerdict(
      merge({ files: { items, complete: true }, autopilot: true, access: cleared }),
      "all-clean",
    );
    expect(v).toMatchObject({ keptFiles: ["packages/domain/src/gate.ts"], keptWhy: [] });
  });

  it("GivenAWiderSessionPr_WhenItsWaitIsShown_ThenTheCardSaysWhyInsideItsLimit", () => {
    const why = { verdict: "wait", reasons: ["kept_path"], gateReasons: [] } as const;
    const shown = prWaitOf({ ...why, source: "session", keptWhy: ["it widens access: x"] });
    expect(shown.text).toBe("waits for your merge (it widens access: x)");
    const long = prWaitOf({ ...why, source: "session", keptWhy: ["y".repeat(500)] });
    expect(long.text.length).toBeLessThanOrEqual(300);
    expect(prWaitOf({ ...why, source: "session" }).text).toContain("owner-merge file");
  });

  it("GivenAClearedPr_WhenTheGateDecides_ThenTheCoreListLetsItGoOnAutopilotOnly", () => {
    const checks = ["check", "adversarial-review", "security-review"];
    const facts = (over: Partial<GateFacts>): GateFacts => ({
      verification: [{ command: "pnpm test", passed: true, output: "ok" }],
      draft: false,
      intoDefaultBranch: true,
      files,
      codeowners: [],
      required: checks.map((name) => ({ name, sourceId: "1" })),
      checks: {
        items: checks.map((name) => ({
          name,
          status: "completed",
          conclusion: "success",
          sourceId: "1",
        })),
        complete: true,
      },
      autopilot: true,
      ...over,
    });
    expect(decideGate(facts({ access: cleared })).wouldAutoMerge).toBe(true);
    expect(decideGate(facts({ access: cleared, autopilot: false })).reasons).toEqual([
      "protected_path",
    ]);
    expect(decideGate(facts({ access: cleared, codeowners: [TOKEN] })).reasons).toEqual([
      "protected_path",
    ]);
    // Not on the gate's own list: held only because access widens.
    const webhooks = file("apps/api/src/github/webhooks.ts");
    const held = decideGate(
      facts({ access: widens, files: { items: [webhooks], complete: true } }),
    );
    expect(held).toMatchObject({
      protectedFiles: [webhooks.path],
      manifestNotes: ["Why you: it widens access: x"],
    });
  });

  it("GivenAClearedPr_WhenItChangesOtherProtectedFiles_ThenThoseStillHold", () => {
    const paths = ["platform/executor/run.sh", "platform/executor/package.json", "package.json"];
    const items = [...paths, "scripts/claude-token.mjs"].map((p) => file(p));
    expect(protectedFiles(items, [], true, [], true)).toEqual([
      "platform/executor/package.json",
      "package.json",
      "scripts/claude-token.mjs",
    ]);
  });
});
