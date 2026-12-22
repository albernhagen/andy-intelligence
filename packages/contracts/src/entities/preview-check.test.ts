import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PREVIEW_CHECK_CAP_MINUTES,
  PREVIEW_CHECK_LIMITS,
  PreviewCheckVerdict,
  previewCheckVerdictFor,
  type PreviewCriterionCheck,
  type PreviewTicketVerdict,
} from "./preview-check";

const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/preview-check.schema.json", import.meta.url),
    "utf8",
  ),
);
const ticketItem = schema.properties.tickets.items;
const criterionItem = ticketItem.properties.criteria.items;
const shotItem = criterionItem.properties.screenshots.items;

const shot = (n = 1) => ({ path: `shots/${n}.png`, caption: "The board" });
const check = (over: Partial<PreviewCriterionCheck> = {}): PreviewCriterionCheck => ({
  criterion: "The page shows the board.",
  result: "pass",
  reason: "",
  evidence: [{ kind: "response", detail: "GET / → 200, <h1>Board</h1>" }],
  screenshots: [],
  ...over,
});
const ticket = (over: Partial<PreviewTicketVerdict> = {}): PreviewTicketVerdict => ({
  key: "AI-1",
  verdict: "pass",
  criteria: [check()],
  ...over,
});
const verdict = (over: Partial<PreviewCheckVerdict> = {}): PreviewCheckVerdict => ({
  summary: "Pass.",
  verdict: "pass",
  tickets: [ticket()],
  blockers: [],
  ...over,
});
const messages = (input: unknown, p = PreviewCheckVerdict) =>
  p.safeParse(input).error?.issues.map((i) => i.message) ?? [];

describe("PreviewCheckVerdict", () => {
  it("GivenTheAgentSchema_WhenComparedWithTheCheck_ThenTheCapsAndFieldsMatch", () => {
    expect(schema.properties.tickets.maxItems).toBe(PREVIEW_CHECK_LIMITS.tickets);
    expect(criterionItem.properties.screenshots.maxItems).toBe(
      PREVIEW_CHECK_LIMITS.screenshotsPerCriterion,
    );
    expect(shotItem.properties.path.maxLength).toBe(PREVIEW_CHECK_LIMITS.path);
    expect(shotItem.properties.caption.maxLength).toBe(PREVIEW_CHECK_LIMITS.caption);
    expect(criterionItem.properties.evidence.maxItems).toBe(PREVIEW_CHECK_LIMITS.evidence);
    expect(criterionItem.properties.evidence.items.properties.kind.enum).not.toContain(
      "screenshot",
    );
    expect(PREVIEW_CHECK_CAP_MINUTES).toBe(10);
    expect(schema.required.sort()).toEqual(Object.keys(verdict()).sort());
    expect(criterionItem.required.sort()).toEqual(Object.keys(check()).sort());
    expect(new RegExp(shotItem.properties.path.pattern).test("a/b.png")).toBe(true);
  });

  it("GivenAValidVerdict_WhenParsed_ThenItIsAccepted", () => {
    expect(messages(verdict())).toEqual([]);
    expect(
      messages(
        verdict({
          tickets: [ticket({ criteria: [check({ evidence: [], screenshots: [shot()] })] })],
        }),
      ),
    ).toEqual([]);
  });

  it.each(["pass", "fail"] as const)("GivenA%sWithNoEvidence_WhenParsed_ThenItIsRejected", (r) => {
    const v = verdict({
      verdict: r,
      tickets: [
        ticket({ verdict: r, criteria: [check({ result: r, evidence: [], screenshots: [] })] }),
      ],
    });
    expect(messages(v)).toContain("pass or fail needs evidence");
  });

  it("GivenASkippedWithoutReason_WhenParsed_ThenItIsRejected", () => {
    const c = check({ result: "skipped", evidence: [] });
    expect(
      messages(verdict({ tickets: [ticket({ verdict: "unverified", criteria: [c] })] })),
    ).toContain("a skipped check needs a reason");
  });

  it("GivenTooManyScreenshotsOnOneCriterion_WhenParsed_ThenItIsRejected", () => {
    const shots = Array.from({ length: 4 }, (_, i) => shot(i));
    const v = verdict({ tickets: [ticket({ criteria: [check({ screenshots: shots })] })] });
    expect(PreviewCheckVerdict.safeParse(v).success).toBe(false);
    const ok = Array.from({ length: 3 }, (_, i) => shot(i));
    expect(
      PreviewCheckVerdict.safeParse(
        verdict({ tickets: [ticket({ criteria: [check({ screenshots: ok })] })] }),
      ).success,
    ).toBe(true);
  });

  it("GivenTooManyScreenshotsInTheVerdict_WhenParsed_ThenItIsRejected", () => {
    const crit = (n: number) => check({ screenshots: [shot(n), shot(n + 1), shot(n + 2)] });
    const make = (count: number) =>
      verdict({
        tickets: [ticket({ criteria: Array.from({ length: count }, (_, i) => crit(i * 3)) })],
      });
    expect(PreviewCheckVerdict.safeParse(make(6)).success).toBe(true); // 18
    expect(PreviewCheckVerdict.safeParse(make(7)).success).toBe(false); // 21
  });

  it.each(["/etc/passwd", "../x.png", "a/../b.png", "C:\\x.png", "a b.png"])(
    "GivenScreenshotPath%s_WhenParsed_ThenItIsRejected",
    (path) => {
      const v = verdict({
        tickets: [ticket({ criteria: [check({ screenshots: [{ path, caption: "x" }] })] })],
      });
      expect(PreviewCheckVerdict.safeParse(v).success).toBe(false);
    },
  );

  it("GivenAScreenshotKindInEvidence_WhenParsed_ThenItIsRejected", () => {
    const c = check({ evidence: [{ kind: "screenshot", detail: "x.png" }] });
    expect(
      PreviewCheckVerdict.safeParse(verdict({ tickets: [ticket({ criteria: [c] })] })).success,
    ).toBe(false);
  });

  it("GivenATestKindInEvidence_WhenParsed_ThenItIsRejected", () => {
    const c = check({ evidence: [{ kind: "test", detail: "unit test passed" }] });
    expect(
      PreviewCheckVerdict.safeParse(verdict({ tickets: [ticket({ criteria: [c] })] })).success,
    ).toBe(false);
    expect(criterionItem.properties.evidence.items.properties.kind.enum).not.toContain("test");
  });

  it("GivenDotDotInAgentSchemaPath_WhenMatched_ThenItIsRejected", () => {
    const re = new RegExp(shotItem.properties.path.pattern);
    expect(re.test("a/../b.png")).toBe(false);
    expect(re.test("../b.png")).toBe(false);
    expect(re.test("a/b..png")).toBe(true);
  });

  it("GivenAWrongVerdict_WhenParsed_ThenItIsRejected", () => {
    expect(messages(verdict({ verdict: "fail" }))).toContain("verdict must be pass");
    expect(messages(verdict({ tickets: [ticket({ verdict: "fail" })] }))).toContain(
      "verdict must be pass",
    );
  });

  it("GivenATicketNotInTheTask_WhenParsed_ThenItIsRejected", () => {
    const p = previewCheckVerdictFor(["AI-1"]);
    expect(p.safeParse(verdict()).success).toBe(true);
    const foreign = verdict({ tickets: [ticket({ key: "AI-2" })] });
    expect(messages(foreign, p as never)).toContain("AI-2 is not a ticket in this task");
    expect(PreviewCheckVerdict.safeParse(foreign).success).toBe(true);
  });
});
