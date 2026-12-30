import { describe, expect, it } from "vitest";
import { alertIdentityStatus } from "./AlertIdentityControl";

describe("alertIdentityStatus", () => {
  it("GivenNeverSetAndAProdProject_WhenShown_ThenTheDefaultIsInUse", () => {
    expect(alertIdentityStatus({ alertIdentity: null, gcpProdProjectId: "medi-prod" })).toBe(
      "In use: ai-alerts-push@medi-prod.iam.gserviceaccount.com (the default for the prod GCP project).",
    );
  });

  it("GivenTurnedOff_WhenShown_ThenOffEvenWithAProdProject", () => {
    expect(alertIdentityStatus({ alertIdentity: "off", gcpProdProjectId: "medi-prod" })).toMatch(
      /^Off:/,
    );
  });
});
