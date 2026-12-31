import { describe, expect, it } from "vitest";
import { MAX_DEFERRED_FINDINGS } from "../packages/contracts/src/entities/ci-fix.ts";
import { reviewedPackages } from "../packages/domain/src/gate-manifest.ts";
import {
  MAX_DEFERRED,
  MARKER,
  ROLES,
  evaluate,
  parseFindings,
  reviewedShaMarker,
  sanitize,
  tableSeverities,
  usageLine,
  writeOutputs,
} from "./review-gate.mjs";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPORT_LINK } from "./review-report.mjs";

const finding = (severity, extra = {}) => ({
  severity,
  title: `${severity} issue`,
  file: "infra/bootstrap/main.tf",
  line: 105,
  description: "why",
  recommendation: "fix",
  ...extra,
});
const output = (findings, summary = "Reviewed IAM.") => JSON.stringify({ summary, findings });

describe("sanitize", () => {
  it("GivenHtmlMentionsPipesAndNewlines_WhenSanitized_ThenNeutralized", () => {
    expect(sanitize("<img src=x> @andy a|b\nnext")).toBe("&lt;img src=x&gt; @​andy a\\|b next");
  });

  it("GivenBackslashBeforePipe_WhenSanitized_ThenPipeStaysEscaped", () => {
    expect(sanitize("a\\|b")).toBe("a\\\\\\|b");
  });

  it("GivenLongText_WhenSanitized_ThenTruncated", () => {
    expect(sanitize("x".repeat(600))).toHaveLength(501);
  });

  it("GivenNullish_WhenSanitized_ThenEmpty", () => {
    expect(sanitize(undefined)).toBe("");
  });
});

describe("parseFindings", () => {
  it("GivenValidOutput_WhenParsed_ThenReturnsFindings", () => {
    expect(parseFindings(output([finding("high")]))?.findings).toHaveLength(1);
  });

  it("GivenInvalidJsonOrShape_WhenParsed_ThenNull", () => {
    expect(parseFindings("")).toBeNull();
    expect(parseFindings("not json")).toBeNull();
    expect(parseFindings(JSON.stringify({ summary: "x" }))).toBeNull();
  });

  it("GivenUnknownSeverity_WhenParsed_ThenNull", () => {
    expect(parseFindings(output([finding("severe")]))).toBeNull();
  });
});

describe("evaluate", () => {
  const base = { mode: "review", accepted: false, sha: "abc123" };

  it("GivenHighFinding_WhenNotAccepted_ThenFails", () => {
    const result = evaluate({ ...base, findings: output([finding("high"), finding("low")]) });
    expect(result.pass).toBe(false);
    expect(result.body).toContain(MARKER);
    expect(result.body).toContain("1 high/critical");
  });

  it("GivenCriticalFinding_WhenAccepted_ThenPassesWithWarning", () => {
    const result = evaluate({ ...base, accepted: true, findings: output([finding("critical")]) });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("accepted by `security-accepted`");
  });

  it("GivenOnlyMediumAndLow_WhenEvaluated_ThenPasses", () => {
    const result = evaluate({ ...base, findings: output([finding("medium"), finding("low")]) });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("no high/critical");
  });

  it("GivenNoFindings_WhenEvaluated_ThenPassesWithoutTable", () => {
    const result = evaluate({ ...base, findings: output([]) });
    expect(result.pass).toBe(true);
    expect(result.body).not.toContain("| Severity |");
  });

  it("GivenFindings_WhenEvaluated_ThenSortedBySeverity", () => {
    const { body } = evaluate({ ...base, findings: output([finding("low"), finding("critical")]) });
    expect(body.indexOf("critical issue")).toBeLessThan(body.indexOf("low issue"));
  });

  describe("access (AI-1506)", () => {
    const answered = (access, over = {}) =>
      evaluate({
        ...base,
        findings: JSON.stringify({ summary: "ok", findings: [], access }),
        ...over,
      }).body;
    const top = (body) => body.split("\n### ")[0].split("\n");

    it("GivenNobodyGetsMore_WhenEvaluated_ThenOnlyTheHiddenMarkerSaysSo", () => {
      const body = answered({ wider: false, why: "ignored" });
      expect(top(body)).toEqual([MARKER, "<!-- reviewed-sha: abc123 -->", "<!-- access: same -->"]);
      expect(body).not.toContain("more access");
    });

    it("GivenWiderAccess_WhenEvaluated_ThenTheMarkerAndALineSayWhyInOneSafeLine", () => {
      const why = "Preview jobs get --> a write\ntoken <!-- access: same -->";
      const body = answered({ wider: true, why });
      const safe = "Preview jobs get --&gt; a write token &lt;!-- access: same --&gt;";
      expect(top(body).at(-1)).toBe(`<!-- access-wider: ${safe} -->`);
      expect(body).toContain(`**Gives more access than before:** ${safe}`);
    });

    it("GivenWiderAccessWithNoSentence_WhenEvaluated_ThenItSaysSo", () => {
      expect(answered({ wider: true })).toContain("<!-- access-wider: the review didn't say how");
    });

    it.each([undefined, null, "same", { wider: "false" }])(
      "GivenNoUsableAnswer_%j_WhenEvaluated_ThenThereIsNoMarker",
      (access) => {
        expect(answered(access)).not.toContain("<!-- access");
      },
    );

    it("GivenTheAdversarialReview_WhenItAnswersToo_ThenItIsIgnored", () => {
      expect(answered({ wider: false }, { role: "adversarial" })).not.toContain("<!-- access");
    });

    it("GivenACarriedVerdict_WhenEvaluated_ThenTheAnswerMovesToTheNewCommit", () => {
      const sha = "a".repeat(40);
      const next = "b".repeat(40);
      const previous = answered({ wider: false }, { sha });
      const { body } = evaluate({ mode: "carried", sha: next, previous, carriedFrom: sha });
      expect(top(body)).toEqual([
        MARKER,
        `<!-- reviewed-sha: ${next} -->`,
        "<!-- access: same -->",
      ]);
    });
  });

  it("GivenAgentOutputMissing_WhenReviewMode_ThenFails", () => {
    const result = evaluate({ ...base, findings: "" });
    expect(result.pass).toBe(false);
    expect(result.body).toContain("not reviewed");
    expect(result.body).toContain("no valid findings");
  });

  it("GivenUnavailable_WhenNotAccepted_ThenFailsWithReason", () => {
    const result = evaluate({ mode: "unavailable", accepted: false, reason: "no token", sha: "x" });
    expect(result.pass).toBe(false);
    expect(result.body).toContain("❌ Security review: not reviewed");
    expect(result.body).toContain("no token");
  });

  it("GivenUnavailable_WhenAccepted_ThenPasses", () => {
    const result = evaluate({ mode: "unavailable", accepted: true, reason: "outage", sha: "x" });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("Andy added `security-accepted`");
  });

  it("GivenASkipByDesign_WhenEvaluated_ThenPassesAsSkipped", () => {
    const result = evaluate({ mode: "skipped", accepted: false, reason: "docs-only", sha: "x" });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("⏭️ Security review: skipped");
    expect(result.body).not.toContain("not reviewed");
  });

  it("GivenForkPr_WhenNotAccepted_ThenFails", () => {
    expect(evaluate({ mode: "fork", accepted: false, sha: "x" }).pass).toBe(false);
    expect(evaluate({ mode: "fork", accepted: true, sha: "x" }).pass).toBe(true);
  });

  it("GivenInjectedMarkupInFinding_WhenEvaluated_ThenEscaped", () => {
    const evil = finding("low", { title: "<script>x</script> @someone" });
    const { body } = evaluate({ ...base, findings: output([evil]) });
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("@someone");
  });
});

describe("usageLine", () => {
  const result = {
    type: "result",
    num_turns: 12,
    total_cost_usd: 0.4567,
    usage: { input_tokens: 1000, cache_read_input_tokens: 20000, output_tokens: 1500 },
  };

  it("GivenResultMessage_WhenFormatted_ThenTurnsTokensAndEstimate", () => {
    expect(usageLine([{ type: "system" }, result])).toBe(
      "Usage: 12 turns, 21,000 input / 1,500 output tokens, ≈ $0.46 API-equivalent (estimate; uses subscription quota, not billed).",
    );
  });

  it("GivenNoResultMessage_WhenFormatted_ThenEmpty", () => {
    expect(usageLine([{ type: "assistant" }])).toBe("");
    expect(usageLine(null)).toBe("");
    expect(usageLine([{ type: "result" }])).toBe("");
  });

  it("GivenUsage_WhenEvaluated_ThenInTheReportNotTheComment", () => {
    const { body, report } = evaluate({
      mode: "review",
      accepted: false,
      sha: "x",
      findings: JSON.stringify({ summary: "", findings: [] }),
      usage: "Usage: 3 turns.",
    });
    expect(body).toContain("<sub>Commit x.");
    expect(body).not.toContain("Usage:");
    expect(report).toContain("<sub>Usage: 3 turns.</sub>");
  });
});

describe("evaluate (adversarial)", () => {
  const base = { role: "adversarial", mode: "review", accepted: false, sha: "def456" };
  const adv = (severity, extra = {}) => ({
    severity,
    title: `${severity} finding`,
    file: "src/paging.ts",
    line: 12,
    scenario: "page=2, size=10 → returns items 11–21 (one extra)",
    recommendation: "use < not <=; add a test for the last page",
    ...extra,
  });
  const out = (findings, resolved) =>
    JSON.stringify({ summary: "Reviewed paging.", findings, resolved });

  it("GivenABlocker_WhenNotAccepted_ThenFailsWithScenarioColumn", () => {
    const result = evaluate({ ...base, findings: out([adv("blocker"), adv("question")]) });
    expect(result.pass).toBe(false);
    expect(result.body).toContain(ROLES.adversarial.marker);
    expect(result.body).toContain("1 blocker");
    expect(result.body).toContain("| Failing scenario |");
    expect(result.body).toContain("page=2, size=10");
  });

  it("GivenABlocker_WhenReviewAccepted_ThenPassesWithWarning", () => {
    const result = evaluate({ ...base, accepted: true, findings: out([adv("blocker")]) });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("accepted by `review-accepted`");
  });

  it("GivenAShouldFix_WhenNotAccepted_ThenFails", () => {
    const result = evaluate({ ...base, findings: out([adv("should-fix"), adv("question")]) });
    expect(result.pass).toBe(false);
    expect(result.body).toContain("1 blocker or should-fix");
  });

  it("GivenAShouldFix_WhenReviewAccepted_ThenPassesWithWarning", () => {
    const result = evaluate({ ...base, accepted: true, findings: out([adv("should-fix")]) });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("accepted by `review-accepted`");
  });

  it("GivenOnlyQuestions_WhenEvaluated_ThenPasses", () => {
    const result = evaluate({ ...base, findings: out([adv("question")]) });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("no blocker or should-fix findings");
  });

  it("GivenSecuritySeverities_WhenParsedAsAdversarial_ThenNull", () => {
    expect(parseFindings(out([adv("high")]), ROLES.adversarial)).toBeNull();
  });

  it("GivenResolvedItems_WhenEvaluated_ThenListedSanitized", () => {
    const { body } = evaluate({ ...base, findings: out([], ["Off-by-one fixed in abc @x"]) });
    expect(body).toContain("**Resolved since the last review:**");
    expect(body).toContain("- Off-by-one fixed in abc @​x");
  });

  it("GivenABlockerAndAQuestion_WhenEvaluated_ThenOnlyTheBlockerIsShownAndTheQuestionFolded", () => {
    const { body } = evaluate({ ...base, findings: out([adv("question"), adv("blocker")]) });
    const fold = body.indexOf("<details><summary>Other findings (1)");
    expect(fold).toBeGreaterThan(body.indexOf("| blocker |"));
    expect(body.indexOf("| question |")).toBeGreaterThan(fold);
    // Fix runs, deferral and the next review read every row, folded or not, worst first.
    expect(tableSeverities(body, ROLES.adversarial)).toEqual(["blocker", "question"]);
  });

  it("GivenOnlyQuestions_WhenEvaluated_ThenAllAreFolded", () => {
    const { body } = evaluate({ ...base, findings: out([adv("question")]) });
    expect(body).toContain("<details><summary>All findings (1): these don't fail the check");
  });

  it("GivenACompletedReview_WhenEvaluated_ThenTheCommentLeavesRoomForTheReportLink", () => {
    const { body, report } = evaluate({ ...base, findings: out([adv("blocker")]) });
    expect(body).toContain(REPORT_LINK);
    expect(body).not.toContain("Reviewed paging.");
    expect(report).toContain("## Summary\n\nReviewed paging.");
    expect(report).toContain("page=2, size=10 → returns items 11–21 (one extra)");
  });

  it("GivenAReport_WhenWritten_ThenCommentAndReportFilesBothHoldIt", () => {
    const dir = mkdtempSync(join(tmpdir(), "review-gate-"));
    const commentFile = join(dir, "c.md");
    const reportFile = join(dir, "r.md");
    writeOutputs({ body: "B", report: "R" }, { commentFile, reportFile });
    expect(readFileSync(commentFile, "utf8")).toBe("B");
    expect(readFileSync(reportFile, "utf8")).toBe("R");
    const none = join(dir, "none.md");
    writeOutputs({ body: "B" }, { commentFile, reportFile: none });
    expect(existsSync(none)).toBe(false);
  });

  it("GivenANeutralRun_WhenEvaluated_ThenNoReportAndNoLinkRoom", () => {
    const result = evaluate({ ...base, mode: "unavailable", reason: "x" });
    expect(result.report).toBeUndefined();
    expect(result.body).not.toContain(REPORT_LINK);
  });

  it("GivenACompletedReview_WhenEvaluated_ThenRecordsTheReviewedSha", () => {
    expect(evaluate({ ...base, findings: out([]) }).body).toContain(reviewedShaMarker("def456"));
  });

  it("GivenANeutralOrForkRun_WhenEvaluated_ThenNoReviewedSha", () => {
    expect(evaluate({ ...base, findings: "" }).body).not.toContain("reviewed-sha");
    expect(evaluate({ ...base, mode: "unavailable", reason: "x" }).body).not.toContain(
      "reviewed-sha",
    );
    expect(evaluate({ ...base, mode: "fork" }).body).not.toContain("reviewed-sha");
  });

  it("GivenNewPackagesLookedUp_WhenReviewed_ThenTheCommentSaysSoAndACarryKeepsIt (AI-1440)", () => {
    const marker = "\n<!-- new-packages: left-pad -->\n";
    const packages = { direct: ["left-pad"], lookedUp: 1, notChecked: ["evil"] };
    const findings = JSON.stringify({ summary: "", findings: [] });
    const sha = "a".repeat(40);
    const reviewed = evaluate({ ...base, sha, findings, packages }).body;
    expect(reviewed).toContain(marker);
    // The merge gate reads the security review's comment, and only that one (AI-1372).
    const security = evaluate({ ...base, role: "security", sha, findings, packages }).body;
    expect([...(reviewedPackages(security, sha) ?? [])]).toEqual(["left-pad"]);
    expect(reviewedPackages(reviewed, sha)).toBeNull();
    expect(reviewed).toContain("New packages: 1 looked up, 1 not checked: `evil`.");
    const next = { ...base, sha: "b".repeat(40), mode: "carried", carriedFrom: sha };
    expect(evaluate({ ...next, previous: reviewed }).body).toContain(marker);
    expect(evaluate({ ...base, findings }).body).not.toContain("ew packages");
    expect(evaluate({ ...base, findings: "", packages }).body).not.toContain("new-packages");
  });

  it("GivenACarriedPassingVerdict_WhenEvaluated_ThenPassesAndRecordsTheNewHead", () => {
    const from = "a".repeat(40);
    const head = "b".repeat(40);
    const previous = evaluate({ ...base, sha: from, findings: out([]) }).body;
    const result = evaluate({ ...base, mode: "carried", sha: head, previous, carriedFrom: from });
    expect(result.pass).toBe(true);
    expect(result.body).toContain(reviewedShaMarker(head));
    expect(result.body).not.toContain(reviewedShaMarker(from));
    expect(result.body).toContain(`Carried forward from ${from} to ${head}`);
  });

  it("GivenACarriedVerdictThatDidNotPass_WhenEvaluated_ThenFailsAsNotReviewed", () => {
    const from = "a".repeat(40);
    const blocked = evaluate({ ...base, sha: from, findings: out([adv("blocker")]) }).body;
    const result = evaluate({
      ...base,
      mode: "carried",
      sha: "b".repeat(40),
      previous: blocked,
      carriedFrom: from,
    });
    expect(result.pass).toBe(false);
    expect(result.body).toContain("not reviewed");
    expect(result.body).not.toContain("reviewed-sha");
  });

  it("GivenACarriedVerdictOnAnotherSha_WhenEvaluated_ThenFails", () => {
    const previous = evaluate({ ...base, sha: "c".repeat(40), findings: out([]) }).body;
    const result = evaluate({
      ...base,
      mode: "carried",
      sha: "b".repeat(40),
      previous,
      carriedFrom: "a".repeat(40),
    });
    expect(result.pass).toBe(false);
  });

  it("GivenAnUnknownRole_WhenEvaluated_ThenThrows", () => {
    expect(() => evaluate({ ...base, role: "nope", findings: out([]) })).toThrow();
  });
});

// AI-982 (ADR-0481): the control App's review-deferred label passes leftover should-fix findings.
describe("evaluate (deferred)", () => {
  const SHA = "c".repeat(40);
  const reviewed = (findings) =>
    evaluate({
      role: "adversarial",
      mode: "review",
      accepted: false,
      findings: JSON.stringify({
        summary: "",
        findings: findings.map((severity, i) => ({
          severity,
          kind: "edge-case",
          title: `t${i} a|b`,
          file: "a.ts",
          line: 1,
          scenario: "s",
          recommendation: "r",
        })),
      }),
      sha: SHA,
    }).body;
  const comment = (keys, sha = SHA) =>
    [
      "<!-- review-deferred -->",
      `<!-- deferred-sha: ${sha} -->`,
      "### Review findings moved to follow-up tickets",
      "",
      ...keys.map((k) => `- [${k}](https://x/p/ai/t/${k}): title`),
    ].join("\n");
  const deferred = (previous, deferral, extra = {}) =>
    evaluate({ role: "adversarial", mode: "deferred", previous, deferral, sha: SHA, ...extra });

  it("GivenShouldFixFindingsWithATicketEach_WhenDeferred_ThenTheCheckPassesNamingTheTickets", () => {
    const result = deferred(reviewed(["should-fix", "question"]), comment(["AI-1", "AI-2"]));
    expect(result.pass).toBe(true);
    expect(result.body).toContain(
      "### ⚠️ Adversarial review: 2 findings moved to follow-up tickets AI-1, AI-2",
    );
    expect(result.body).toContain(reviewedShaMarker(SHA));
    expect(result.body).not.toMatch(/^### ❌/m);
    // A second deferred run on the same head passes again without stacking notes.
    const again = deferred(result.body, comment(["AI-1", "AI-2"]));
    expect(again.pass).toBe(true);
    expect(again.body.match(/Passed with `review-deferred`/g)).toHaveLength(1);
  });

  it.each([
    ["a blocker", ["blocker", "should-fix"], ["AI-1", "AI-2"], "a blocker is open"],
    [
      "questions only (a passing verdict)",
      ["question"],
      ["AI-1"],
      "no failed verdict on this commit",
    ],
    [
      "four findings",
      ["should-fix", "should-fix", "should-fix", "question"],
      ["AI-1", "AI-2", "AI-3", "AI-4"],
      "more than 3 findings",
    ],
    [
      "too few tickets",
      ["should-fix", "should-fix"],
      ["AI-1"],
      "fewer follow-up tickets than findings",
    ],
  ])("GivenTheVerdictHas%s_WhenDeferred_ThenTheCheckStaysFailed", (_, severities, keys, why) => {
    const result = deferred(reviewed(severities), comment(keys));
    expect(result.pass).toBe(false);
    expect(result.body).toContain(`Deferral refused: ${why}`);
  });

  it("GivenADeferralForAnotherCommitOrAnOlderVerdict_WhenDeferred_ThenTheCheckStaysFailed", () => {
    expect(deferred(reviewed(["should-fix"]), comment(["AI-1"], "d".repeat(40))).pass).toBe(false);
    expect(
      deferred(reviewed(["should-fix"]), comment(["AI-1"]), { sha: "e".repeat(40) }).pass,
    ).toBe(false);
    expect(deferred("", comment(["AI-1"])).pass).toBe(false);
  });

  it("GivenAnOlderDeferralCommentBeforeTheNewest_WhenDeferred_ThenOnlyTheNewestKeysCount", () => {
    const stale = comment(["AI-1", "AI-2"]);
    const newest = comment(["AI-3"], "d".repeat(40));
    const result = deferred(reviewed(["should-fix", "question"]), `${stale}\n${newest}`);
    expect(result.pass).toBe(false);
    expect(result.body).toContain("no deferral comment for this commit");
  });

  it("GivenTheSecurityRole_WhenDeferred_ThenNothingPasses", () => {
    const result = evaluate({ role: "security", mode: "deferred", previous: "x", sha: SHA });
    expect(result.pass).toBe(false);
  });

  it("GivenTheContractsCap_WhenCompared_ThenTheGateDefersTheSameNumber", () => {
    expect(MAX_DEFERRED).toBe(MAX_DEFERRED_FINDINGS);
    expect(ROLES.adversarial.deferrable).toEqual(["should-fix", "question"]);
  });
});

describe("evaluate: platform findings (AI-684, ADR-0562)", () => {
  const base = { mode: "review", accepted: false, sha: "abc123" };
  const platform = {
    platform: new Set(["scripts/eslint-split.mjs", ".github/workflows/ci.yml"]),
    changed: new Set(["src/app.ts", ".github/workflows/ci.yml"]),
  };

  it("GivenABlockerOnAnUnchangedPlatformFile_WhenEvaluated_ThenItPassesAndListsItApart", () => {
    const result = evaluate({
      ...base,
      role: "adversarial",
      platform,
      findings: output([finding("blocker", { file: "scripts/eslint-split.mjs", scenario: "s" })]),
    });
    expect(result.pass).toBe(true);
    expect(result.body).toContain("no blocker or should-fix findings");
    expect(result.body).toContain("**Platform findings (1)**");
    expect(result.body).toContain("| platform blocker |");
    // Deferred mode and fix tasks read the table: platform rows never count there.
    expect(tableSeverities(result.body, ROLES.adversarial)).toEqual([]);
  });

  it("GivenABlockerOnAPlatformFileThePrChanged_WhenEvaluated_ThenItStillFails", () => {
    const result = evaluate({
      ...base,
      role: "adversarial",
      platform,
      findings: output([finding("blocker", { file: "./.github/workflows/ci.yml:12" })]),
    });
    expect(result.pass).toBe(false);
    expect(result.body).not.toContain("Platform findings");
  });

  it("GivenNoPlatformContext_WhenEvaluated_ThenEveryFindingCountsAsBefore", () => {
    const result = evaluate({
      ...base,
      findings: output([finding("high", { file: "scripts/eslint-split.mjs" })]),
    });
    expect(result.pass).toBe(false);
  });

  it("GivenAPlatformFindingBesideAnOwnBlocker_WhenEvaluated_ThenOnlyTheOwnOneHoldsIt", () => {
    const result = evaluate({
      ...base,
      platform,
      findings: output([
        finding("medium", { file: "scripts/eslint-split.mjs" }),
        finding("high", { file: "src/app.ts" }),
      ]),
    });
    expect(result.pass).toBe(false);
    expect(result.body).toContain("1 high/critical");
    expect(result.body).toContain("high 1 · medium 0");
    expect(tableSeverities(result.body, ROLES.security)).toEqual(["high"]);
  });

  it("GivenACriticalSecurityFindingOnAnUnchangedPlatformFile_WhenEvaluated_ThenItStillFails", () => {
    const result = evaluate({
      ...base,
      platform,
      findings: output([finding("critical", { file: "scripts/eslint-split.mjs" })]),
    });
    expect(result.pass).toBe(false);
    expect(result.body).not.toContain("Platform findings");
  });
});
