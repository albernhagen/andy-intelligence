import { describe, expect, it } from "vitest";
import { chartSeries } from "./UsagePanel";

/** AI-1060: the usage charts never reuse a colour, however many projects. */
const DAY = "2026-12-22T00:00:00.000Z";
const series = (key: string, calls: number) => ({
  key,
  label: key.toUpperCase(),
  usage: [{ day: DAY, codeHostCalls: calls, agentMinutes: 0 }],
});

describe("chartSeries (AI-1060)", () => {
  it("GivenTenProjectsAndThePlatform_WhenCharted_ThenFourBusiestOtherAndPlatformEachOwnColour", () => {
    const projects = Array.from({ length: 10 }, (_, i) => series(`p${i}`, i + 1));
    const shown = chartSeries([...projects, series("_platform", 7)], "codeHostCalls");
    expect(shown.map((s) => s.key)).toEqual(["p9", "p8", "p7", "p6", "_other", "_platform"]);
    expect(shown.find((s) => s.key === "_other")?.usage[0]?.codeHostCalls).toBe(21);
    expect(new Set(shown.map((s) => s.color)).size).toBe(shown.length);
    expect(shown.some((s) => s.color.includes("--border"))).toBe(false);
  });

  it("GivenProjectsWithNothing_WhenCharted_ThenTheyAreLeftOut", () => {
    expect(chartSeries([series("ai", 0), series("_platform", 0)], "codeHostCalls")).toEqual([]);
  });
});
