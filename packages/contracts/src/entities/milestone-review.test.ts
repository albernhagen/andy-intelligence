import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MILESTONE_REVIEW_LIMITS,
  MILESTONE_REVIEW_SECTIONS,
  FindingDecisionInput,
  MilestoneReviewOutput,
  findingTicketMarker,
  reviewFindings,
  staleFindingClaim,
  FINDING_CLAIM_STALE_MS,
} from "./milestone-review";

// The schema the milestone-review agent gets; MilestoneReviewOutput is the control plane's check.
const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/milestone-review.schema.json", import.meta.url),
    "utf8",
  ),
);

const finding = {
  title: "Restore job reads every bucket",
  severity: "high",
  evidence: "infra/backup/iam.tf grants storage.admin",
  suggestedTicket: { title: "Narrow the restore role", body: "Grant objectViewer on one bucket." },
  epicKey: "OPS-5",
};
const section = { summary: "Checked the IAM the milestone added.", findings: [finding] };
const valid = {
  summary: "The outcome holds; one IAM grant is too broad.",
  architecture: { summary: "Fits.", findings: [] },
  security: section,
  product: { summary: "Outcome true end to end.", findings: [] },
};

describe("MilestoneReviewOutput (AI-483)", () => {
  it("GivenAllThreeSections_WhenParsed_ThenAccepted", () => {
    expect(MilestoneReviewOutput.parse(valid)).toEqual(valid);
  });

  it.each(MILESTONE_REVIEW_SECTIONS)("GivenNo%sSection_WhenParsed_ThenRejected", (key) => {
    const { [key]: _gone, ...rest } = valid;
    void _gone;
    expect(MilestoneReviewOutput.safeParse(rest).success).toBe(false);
  });

  it("GivenTooManyFindingsOrAnUnknownSeverity_WhenParsed_ThenRejected", () => {
    const many = { ...valid, security: { ...section, findings: Array(11).fill(finding) } };
    expect(MilestoneReviewOutput.safeParse(many).success).toBe(false);
    const odd = {
      ...valid,
      security: { ...section, findings: [{ ...finding, severity: "urgent" }] },
    };
    expect(MilestoneReviewOutput.safeParse(odd).success).toBe(false);
  });

  it("GivenTheAgentSchema_WhenRead_ThenItMatchesTheContract", () => {
    expect(schema.required).toEqual(["summary", "architecture", "security", "product"]);
    expect(schema.properties.summary.maxLength).toBe(MILESTONE_REVIEW_LIMITS.summary);
    for (const key of MILESTONE_REVIEW_SECTIONS) {
      const s = schema.properties[key];
      expect(s.properties.findings.maxItems).toBe(MILESTONE_REVIEW_LIMITS.findings);
      const item = s.properties.findings.items;
      expect(item.properties.severity.enum).toEqual(["low", "medium", "high", "critical"]);
      expect(item.properties.evidence.maxLength).toBe(MILESTONE_REVIEW_LIMITS.evidence);
      expect(item.required).toEqual([
        "title",
        "severity",
        "evidence",
        "suggestedTicket",
        "epicKey",
      ]);
    }
  });

  it("GivenAStoredReview_WhenFindingsListed_ThenEachHasItsSectionIdAndDecision", () => {
    const listed = reviewFindings({
      output: MilestoneReviewOutput.parse(valid),
      decisions: {
        "security-1": {
          state: "dismissed",
          ticketId: null,
          ticketKey: null,
          reason: "Accepted risk.",
          decidedBy: "user:andy",
          decidedAt: "2026-12-03T12:00:00.000Z",
        },
      },
    });
    expect(listed.map((f) => [f.id, f.section, f.decision?.state])).toEqual([
      ["security-1", "security", "dismissed"],
    ]);
    expect(reviewFindings({ output: null, decisions: {} })).toEqual([]);
  });

  it("GivenADismissWithoutAReason_WhenParsed_ThenRejected", () => {
    expect(FindingDecisionInput.safeParse({ decision: "dismiss" }).success).toBe(false);
    expect(FindingDecisionInput.safeParse({ decision: "ticket" }).success).toBe(true);
  });

  it("GivenATicketClaimWithNoTicket_WhenOlderThanTheWindow_ThenStale", () => {
    const claim = {
      state: "ticketed" as const,
      ticketId: null,
      ticketKey: null,
      reason: null,
      decidedBy: "user:u" as const,
      decidedAt: "2026-12-03T12:00:00.000Z",
    };
    const at = Date.parse(claim.decidedAt);
    expect(staleFindingClaim(claim, at + FINDING_CLAIM_STALE_MS)).toBe(false);
    expect(staleFindingClaim(claim, at + FINDING_CLAIM_STALE_MS + 1)).toBe(true);
    expect(staleFindingClaim({ ...claim, ticketId: "t1", ticketKey: "A-1" }, at + 1e9)).toBe(false);
    expect(staleFindingClaim({ ...claim, state: "dismissed" }, at + 1e9)).toBe(false);
  });

  it("GivenARunAndFinding_WhenMarked_ThenTheMarkerNamesBoth", () => {
    expect(findingTicketMarker("run-1", "security-2")).toBe(
      "(milestone review run-1, finding security-2)",
    );
  });
});
