import { describe, expect, it } from "vitest";
import { FakeHealthProbe } from "./health-probe";

describe("FakeHealthProbe", () => {
  it("GivenNoResultSet_WhenAsked_ThenItAnswers200AndKeepsTheUrl", async () => {
    const probe = new FakeHealthProbe();
    expect(await probe.check("https://app.example.com/health")).toEqual({ ok: true, status: 200 });
    expect(probe.asked).toEqual(["https://app.example.com/health"]);
  });

  it("GivenThrows_WhenAsked_ThenItRejects", async () => {
    const probe = new FakeHealthProbe();
    probe.result = "throws";
    await expect(probe.check("https://app.example.com/health")).rejects.toThrow("probe bug");
  });
});
