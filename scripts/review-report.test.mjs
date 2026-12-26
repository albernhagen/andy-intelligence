import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { ROLES } from "./review-gate.mjs";
import {
  MAX_REPORT_BYTES,
  MAX_REPORT_FIELD,
  REPORT_LINK,
  buildReport,
  ghPut,
  publishReport,
  sanitizeBlock,
} from "./review-report.mjs";

const SHA = "c".repeat(40);
const finding = (extra = {}) => ({
  severity: "blocker",
  kind: "logic-error",
  title: "Off by one",
  file: "src/paging.ts",
  line: 12,
  scenario: "page=2\nreturns 11 items",
  recommendation: "use <",
  ...extra,
});
const report = (extra = {}) =>
  buildReport({
    role: ROLES.adversarial,
    verdict: "❌ Adversarial review: 1 blocker or should-fix",
    sha: SHA,
    summary: "Reviewed paging.",
    own: [finding()],
    onPlatform: [],
    resolved: [],
    usage: "",
    ...extra,
  });

describe("sanitizeBlock", () => {
  it("GivenHtmlMentionsFencesAndHeadings_WhenSanitized_ThenNeutralizedButNewlinesKept", () => {
    expect(sanitizeBlock("<img src=x> @andy\n# Title\n```js\nx\n```")).toBe(
      "&lt;img src=x&gt; @​andy\n\\# Title\n\\`\\`\\`js\nx\n\\`\\`\\`",
    );
  });

  it("GivenAHugeField_WhenSanitized_ThenCut", () => {
    expect(sanitizeBlock("a".repeat(MAX_REPORT_FIELD + 10))).toHaveLength(MAX_REPORT_FIELD + 1);
  });
});

describe("buildReport", () => {
  it("GivenFindings_WhenBuilt_ThenEveryFieldIsWholeAndMultiLine", () => {
    const body = report({ scenario: "x" });
    expect(body).toContain("# Adversarial review of cccccccccccc");
    expect(body).toContain("## Summary\n\nReviewed paging.");
    expect(body).toContain("### 1. Off by one");
    expect(body).toContain("**Kind:** logic-error");
    expect(body).toContain("**Where:** `src/paging.ts:12`");
    expect(body).toContain("**Failing scenario:**\n\npage=2\nreturns 11 items");
    expect(body).toContain("**Fix:**\n\nuse &lt;");
  });

  it("GivenPlatformAndResolvedFindings_WhenBuilt_ThenEachHasItsSection", () => {
    const body = report({
      own: [],
      onPlatform: [finding({ severity: "question" })],
      resolved: ["Old: fixed in abc"],
      usage: "Usage: 3 turns.",
    });
    expect(body).toContain("## Findings\n\nNone.");
    expect(body).toContain("## Platform findings (1)");
    expect(body).toContain("**Severity:** platform question");
    expect(body).toContain("## Resolved since the last review (1)\n\n- Old: fixed in abc");
    expect(body).toContain("<sub>Usage: 3 turns.</sub>");
  });

  it("GivenFindingsOverTheSizeCap_WhenBuilt_ThenTheBodyIsCutWithANote", () => {
    const big = Array.from({ length: 80 }, () => finding({ scenario: "x".repeat(19_000) }));
    const body = report({ own: big });
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(body).toContain("the report was cut at 1 MB");
  });
});

describe("publishReport", () => {
  const comment = `head\n\n${REPORT_LINK}\n\ntable`;
  const args = { repo: "o/r", pr: "7", role: "security", sha: SHA, report: "R", comment };

  it("GivenAPublish_WhenItWorks_ThenPutsOnTheReviewedCommitAndLinks", () => {
    const calls = [];
    const result = publishReport({ ...args, put: (path, fields) => calls.push({ path, fields }) });
    expect(calls).toEqual([
      {
        path: "repos/o/r/pulls/7/artifacts/security-review",
        fields: { type: "generic", commit_oid: SHA, body: "R" },
      },
    ]);
    expect(result.published).toBe(true);
    expect(result.comment).toContain(
      "Full report: `security-review` for ccccccc on the PR's [Artifacts tab](https://github.com/o/r/pull/7/artifacts).",
    );
    expect(result.comment).not.toContain(REPORT_LINK);
  });

  it("GivenGitHubRefuses_WhenPublished_ThenTheCommentSaysWhyInOneSafeLine", () => {
    const result = publishReport({
      ...args,
      put: () => {
        throw Object.assign(new Error("x"), { stderr: "HTTP 503 <b>@x</b>\nmore" });
      },
    });
    expect(result.published).toBe(false);
    expect(result.comment).toContain(
      "<sub>Full report not published (HTTP 503 &lt;b&gt;@​x&lt;/b&gt; more); every finding is in this comment.</sub>",
    );
  });

  it("GivenNoLinkRoom_WhenPublished_ThenNothingIsPut", () => {
    let called = false;
    const result = publishReport({ ...args, comment: "head", put: () => (called = true) });
    expect(called).toBe(false);
    expect(result).toEqual({ comment: "head", published: false });
  });

  it.each([
    [{ sha: "short" }, "no reviewed commit"],
    [{ pr: "" }, "no PR to publish to"],
    [{ repo: "o/r; rm" }, "no PR to publish to"],
  ])("GivenBadInput %j_WhenPublished_ThenNothingIsPut", (bad, why) => {
    let called = false;
    const result = publishReport({ ...args, ...bad, put: () => (called = true) });
    expect(called).toBe(false);
    expect(result.comment).toContain(why);
  });
});

describe("ghPut", () => {
  it("GivenAReportFile_WhenPut_ThenGhReadsTheBodyFromIt", () => {
    const calls = [];
    ghPut((cmd, argv) => calls.push([cmd, argv]))(
      "repos/o/r/pulls/7/artifacts/security-review",
      { type: "generic", commit_oid: SHA },
      "/tmp/r.md",
    );
    expect(calls[0]).toEqual([
      "gh",
      [
        "api",
        "-X",
        "PUT",
        "repos/o/r/pulls/7/artifacts/security-review",
        "-f",
        "type=generic",
        "-f",
        `commit_oid=${SHA}`,
        "-F",
        "body=@/tmp/r.md",
      ],
    ]);
  });
});
