import type { Run, StoredPreviewVerdict } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import {
  PREVIEW_CHECK_NAME,
  failedPreviewCriteria,
  previewFailureLine,
  previewFailureOn,
  previewGateAction,
} from "./preview-gate";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

const criterion = (name: string, result: "pass" | "fail" | "skipped") => ({
  criterion: name,
  result,
  reason: result === "skipped" ? "needs a login" : "",
  evidence:
    result === "skipped" ? [] : [{ kind: "request" as const, detail: `GET / showed ${result}` }],
  screenshots: [],
});

const verdict = (...results: ("pass" | "fail" | "skipped")[]): StoredPreviewVerdict => ({
  summary: "Checked the preview.",
  verdict: results.includes("fail") ? "fail" : "pass",
  tickets: [
    {
      key: "AI-1",
      verdict: results.includes("fail")
        ? "fail"
        : results.every((r) => r === "skipped")
          ? "unverified"
          : "pass",
      criteria: results.map((r, i) => criterion(`Criterion ${i + 1}`, r)),
    },
  ],
});

const previewRun = (
  gitSha: string,
  v: StoredPreviewVerdict | null,
  createdAt: string,
  ticketId = "t1",
): Run =>
  ({
    id: `r-${createdAt}`,
    ticketId,
    step: "preview-check",
    createdAt,
    previewCheck: { url: "https://pr-7---web-preview-1.a.run.app", service: "web", pr: 7, gitSha },
    previewVerdict: v,
  }) as unknown as Run;

describe("previewGateAction", () => {
  it("GivenEveryCriterionPassedOrSkipped_WhenJudged_ThenThePrIsMarkedReady", () => {
    expect(previewGateAction(verdict("pass", "pass"))).toBe("ready");
    expect(previewGateAction(verdict("pass", "skipped"))).toBe("ready");
    expect(previewGateAction(verdict("skipped", "skipped"))).toBe("ready");
  });

  it("GivenAnyCriterionFailed_WhenJudged_ThenAFixIsQueued", () => {
    expect(previewGateAction(verdict("pass", "fail", "skipped"))).toBe("fix");
  });
});

describe("previewFailureOn", () => {
  it("GivenAFailedVerdictOnTheHead_WhenRead_ThenTheFailedCriteriaAndEvidenceAreTheCheckLog", () => {
    const failure = previewFailureOn(
      [previewRun(HEAD, verdict("pass", "fail"), "2026-12-01T10:00:00Z")],
      "t1",
      HEAD,
    );
    expect(failure?.name).toBe(PREVIEW_CHECK_NAME);
    const log = JSON.parse(failure!.log!);
    expect(log.failedCriteria).toEqual([
      {
        key: "AI-1",
        criterion: "Criterion 2",
        evidence: ["request: GET / showed fail"],
        screenshots: [],
      },
    ]);
  });

  it("GivenTheNewestVerdictOnTheHeadPassed_WhenRead_ThenNoFailure", () => {
    const runs = [
      previewRun(HEAD, verdict("fail"), "2026-12-01T10:00:00Z"),
      previewRun(HEAD, verdict("pass"), "2026-12-01T11:00:00Z"),
    ];
    expect(previewFailureOn(runs, "t1", HEAD)).toBeNull();
  });

  it("GivenAFailureOnAnOlderHeadAnotherTicketOrNoVerdict_WhenRead_ThenNoFailure", () => {
    expect(
      previewFailureOn([previewRun(OLD, verdict("fail"), "2026-12-01T10:00:00Z")], "t1", HEAD),
    ).toBeNull();
    expect(
      previewFailureOn(
        [previewRun(HEAD, verdict("fail"), "2026-12-01T10:00:00Z", "t2")],
        "t1",
        HEAD,
      ),
    ).toBeNull();
    expect(
      previewFailureOn([previewRun(HEAD, null, "2026-12-01T10:00:00Z")], "t1", HEAD),
    ).toBeNull();
  });
});

describe("previewFailureLine", () => {
  it("GivenAFailure_WhenWrittenForTheCapNote_ThenItNamesTheFailedCriteria", () => {
    const failure = previewFailureOn(
      [previewRun(HEAD, verdict("fail", "pass", "fail"), "2026-12-01T10:00:00Z")],
      "t1",
      HEAD,
    );
    expect(previewFailureLine(failure)).toBe(" Failed preview criteria: Criterion 1; Criterion 3.");
    expect(previewFailureLine(null)).toBe("");
    expect(failedPreviewCriteria(verdict("pass"))).toEqual([]);
  });
});
