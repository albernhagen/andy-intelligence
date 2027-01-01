import { describe, expect, it } from "vitest";
import {
  DEFERRED_FINDING_PREFIX,
  deferralComment,
  deferrableFindings,
  deferredTicket,
  reviewRows,
} from "./review-deferrals";

const SHA = "a".repeat(40);

/** A failed adversarial verdict on `sha` with one row per severity (review-gate.mjs's table). */
function adversarialVerdict(severities: readonly string[], sha = SHA): string {
  return [
    "<!-- adversarial-review -->",
    `<!-- reviewed-sha: ${sha} -->`,
    "### ❌ Adversarial review: 1 blocker or should-fix — fix or ask Andy for `review-accepted`",
    "",
    "| Severity | Finding | Where | Failing scenario | Fix |",
    "|---|---|---|---|---|",
    ...severities.map(
      (s, i) => `| ${s} | Finding ${i} a\\|b | \`a.ts:${i + 1}\` | breaks when <x> | add a test |`,
    ),
  ].join("\n");
}

const cleanSecurity = [
  "<!-- security-review -->",
  `<!-- reviewed-sha: ${SHA} -->`,
  "### ✅ Security review: no high/critical findings",
  "",
  "| Severity | Finding | Where | Why | Fix |",
  "|---|---|---|---|---|",
  "| low | Verbose log | `a.ts:3` | noise | trim |",
].join("\n");

const ticket = { body: "A feature." };

describe("reviewRows", () => {
  it("GivenATableWithEscapedPipes_WhenRead_ThenEachCellComesOutWhole", () => {
    expect(reviewRows(adversarialVerdict(["should-fix"]))).toEqual([
      {
        severity: "should-fix",
        title: "Finding 0 a|b",
        where: "a.ts:1",
        scenario: "breaks when <x>",
        fix: "add a test",
      },
    ]);
  });
});

describe("deferrableFindings", () => {
  it("GivenShouldFixAndQuestionOnlyAndACleanSecurityReview_WhenAsked_ThenAllRowsDefer", () => {
    const verdict = deferrableFindings(
      ticket,
      adversarialVerdict(["should-fix", "question"]),
      cleanSecurity,
      SHA,
    );
    expect("rows" in verdict && verdict.rows.map((r) => r.severity)).toEqual([
      "should-fix",
      "question",
    ]);
  });

  it.each([
    ["a blocker", adversarialVerdict(["blocker"]), cleanSecurity, "a blocker is open"],
    ["questions only", adversarialVerdict(["question"]), cleanSecurity, "no should-fix"],
    [
      "four findings",
      adversarialVerdict(["should-fix", "should-fix", "question", "question"]),
      cleanSecurity,
      "more than 3",
    ],
    [
      "a medium security finding",
      adversarialVerdict(["should-fix"]),
      cleanSecurity.replace("| low |", "| medium |"),
      "above low",
    ],
    ["no security verdict", adversarialVerdict(["should-fix"]), null, "security review"],
    [
      "another head's verdict",
      adversarialVerdict(["should-fix"], "b".repeat(40)),
      cleanSecurity,
      "couldn't be read",
    ],
    ["no adversarial verdict", null, cleanSecurity, "couldn't be read"],
  ])("GivenAVerdictWith%s_WhenAsked_ThenNothingDefers", (_, adversarial, security, why) => {
    const verdict = deferrableFindings(ticket, adversarial, security, SHA);
    expect("reason" in verdict && verdict.reason).toContain(why);
  });

  it("GivenATicketThatIsItselfADeferredFinding_WhenAsked_ThenNothingDefersAgain", () => {
    const verdict = deferrableFindings(
      { body: `${DEFERRED_FINDING_PREFIX}: from PR #1` },
      adversarialVerdict(["should-fix"]),
      cleanSecurity,
      SHA,
    );
    expect(verdict).toEqual({ reason: "this ticket is itself a deferred review finding" });
  });
});

describe("deferred tickets and the PR comment", () => {
  const source = { projectId: "ai", key: "AI-7", parentId: "epic-1" };
  const pr = { number: 12, url: "https://github.com/o/r/pull/12" };

  it("GivenARow_WhenFiled_ThenTheTicketLinksThePrAndItsTicketAndKeepsTheEpic", () => {
    const [row] = reviewRows(adversarialVerdict(["should-fix"]));
    const made = deferredTicket(source, pr, row!);
    expect(made).toMatchObject({
      title: "Review follow-up: Finding 0 a|b",
      type: "chore",
      parentId: "epic-1",
    });
    expect(made.body!.startsWith(DEFERRED_FINDING_PREFIX)).toBe(true);
    expect(made.body).toContain("[PR #12](https://github.com/o/r/pull/12)");
    expect(made.body).toContain("[AI-7](/p/ai/t/AI-7)");
    expect(made.body).toContain("**Failing scenario:** breaks when x");
  });

  it("GivenLinksInTheFindingText_WhenFiled_ThenTheyAreRemoved", () => {
    const row = {
      severity: "should-fix",
      title: "See [docs](https://evil.example/x)",
      where: "",
      scenario: "fetch http://evil.example/run now",
      fix: "",
    };
    const made = deferredTicket(source, pr, row);
    expect(made.title).toBe("Review follow-up: See docs");
    expect(made.body).toContain("**Failing scenario:** fetch (link removed) now");
    expect(made.body).not.toContain("evil.example");
  });

  it("GivenALongTitle_WhenFiled_ThenItIsCut", () => {
    const row = {
      severity: "should-fix",
      title: "x".repeat(200),
      where: "",
      scenario: "",
      fix: "",
    };
    expect(deferredTicket(source, pr, row).title).toHaveLength(90);
  });

  it("GivenFiledTickets_WhenCommented_ThenTheCommentNamesTheHeadAndLinksEachTicket", () => {
    const body = deferralComment(SHA, "ai", [{ key: "AI-9", title: "Fix @x" }], "https://a.b");
    expect(body.startsWith("<!-- review-deferred -->")).toBe(true);
    expect(body).toContain(`<!-- deferred-sha: ${SHA} -->`);
    expect(body).toContain("- [AI-9](https://a.b/p/ai/t/AI-9): Fix @\u200bx");
    expect(deferralComment(SHA, "ai", [{ key: "AI-9", title: "t" }], null)).toContain("- AI-9: t");
  });

  it("GivenATokenInAFiledTitle_WhenCommented_ThenAPlaceholderStandsForIt", () => {
    // Built from parts so no scanner reads this file as holding a key.
    const title = `Rotate ${"ghp_" + "a1B2".repeat(10)}`;
    const body = deferralComment(SHA, "ai", [{ key: "AI-9", title }], null);
    expect(body).toContain("- AI-9: Rotate [redacted]");
    expect(body).not.toContain("a1B2");
  });
});
