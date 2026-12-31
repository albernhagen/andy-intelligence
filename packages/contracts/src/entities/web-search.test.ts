import { describe, expect, it } from "vitest";
import { RefineOutput } from "./agent-output";
import { RunContextResponse } from "./run-callbacks";
import { WEB_SEARCH_LIMITS, webFindingsOf, webSearchesOf } from "./web-search";

/** AI-1472 (ADR-0743): what a web search task's result and report may carry. */
const ok = { claim: "Vite 8 needs Node 22.", url: "https://vite.dev/guide" };

describe("webFindingsOf", () => {
  it("GivenEntriesWithoutAnHttpsSourceOrAClaim_WhenRead_ThenOnlyTheSoundOneIsKept", () => {
    expect(
      webFindingsOf([
        ok,
        { claim: "No source" },
        { claim: "Plain http", url: "http://vite.dev" },
        { claim: "Script", url: "javascript:alert(1)" },
        { claim: " ", url: "https://vite.dev" },
        { claim: "x".repeat(WEB_SEARCH_LIMITS.claim + 1), url: "https://vite.dev" },
        "text",
      ]),
    ).toEqual([ok]);
  });

  it("GivenNotAListOrTooMany_WhenRead_ThenNoneOrTheCap", () => {
    expect(webFindingsOf("x")).toEqual([]);
    expect(webFindingsOf(Array.from({ length: 50 }, () => ok))).toHaveLength(
      WEB_SEARCH_LIMITS.findings,
    );
  });

  it("GivenABadFinding_WhenARefineResultIsParsed_ThenTheRestOfTheResultStands", () => {
    const shape = RefineOutput.shape.webFindings;
    expect(shape.parse([{ claim: 1 }, ok])).toEqual([ok]);
    expect(shape.parse(undefined) ?? []).toEqual([]);
  });
});

describe("webSearchesOf", () => {
  it("GivenTheExecutorsLongestQuery_WhenRead_ThenItIsKeptWhole", () => {
    // scripts/executor-web-search.mjs cuts at 500 characters and says how long the query was.
    const query = `${"q".repeat(500)}… (123456789 characters in all)`;
    const log = { calls: [{ query, refused: false, searches: null }], omitted: 0 };
    expect(webSearchesOf(log)).toEqual(log);
    expect(query.length).toBeLessThanOrEqual(WEB_SEARCH_LIMITS.query);
  });

  it("GivenSomethingElse_WhenRead_ThenNotRecorded", () => {
    expect(webSearchesOf(undefined)).toBeNull();
    expect(webSearchesOf(["vite 8"])).toBeNull();
    expect(webSearchesOf({ calls: [{ query: 3 }], omitted: 0 })).toBeNull();
  });
});

describe("run context webSearchCap", () => {
  it("GivenACapOverTheLimit_WhenParsed_ThenRefused", () => {
    const { webSearchCap } = RunContextResponse.shape;
    expect(webSearchCap.safeParse(WEB_SEARCH_LIMITS.perTask).success).toBe(true);
    expect(webSearchCap.safeParse(WEB_SEARCH_LIMITS.perTask + 1).success).toBe(false);
    expect(webSearchCap.safeParse(0).success).toBe(false);
  });
});
