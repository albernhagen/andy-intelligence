import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_PROFILE, buildProfile } from "./executor-profile.mjs";
import { buildReport } from "./executor-report.mjs";
import {
  MAX_WEB_SEARCHES,
  WEB_SEARCH_CAP_ENV,
  WEB_SEARCH_DENIED,
  webSearches,
  withFoundPages,
} from "./executor-web-search.mjs";

/** AI-1472 (ADR-0743): the profile entries that may search, and what the task's log says they did. */
const profile = JSON.parse(readFileSync(DEFAULT_PROFILE, "utf8"));
const ROOT = "/work/proj";

describe("web search entries (AI-1472, ADR-0743)", () => {
  const other = (step) =>
    buildProfile({
      profile,
      step,
      root: ROOT,
      verifyHost: "a.run.app",
      previewHost: "pr-3---app-preview-abc123-uc.a.run.app",
    });
  const search = (step, entry = profile.steps[step], webSearchCap = 5) =>
    buildProfile({
      profile: { ...profile, steps: { ...profile.steps, [step]: entry } },
      step,
      root: ROOT,
      webSearchCap,
    });

  it("GivenEitherEntry_WhenBuilt_ThenItSearchesWithTheCapAndFetchesNoPage", () => {
    for (const step of ["refine-search", "spike"]) {
      const { permissions, env } = search(step);
      expect(permissions.allow, step).toContain("WebSearch");
      expect(permissions.deny, step).not.toContain("WebSearch");
      expect(permissions.deny, step).toEqual(expect.arrayContaining(WEB_SEARCH_DENIED));
      expect(env, step).toMatchObject({
        [WEB_SEARCH_CAP_ENV]: "5",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_DISABLE_CRON: "1",
      });
    }
  });

  it("GivenTheSpikeEntry_WhenBuilt_ThenItsSandboxIsExactlyTheBuilds", () => {
    expect(search("spike").sandbox).toEqual(other("build").sandbox);
  });

  it("GivenTheRefineEntry_WhenBuilt_ThenItHasNoShellAndNoEdits", () => {
    const { deny, allow } = search("refine-search").permissions;
    for (const tool of ["Bash", "Edit", "Write"]) {
      expect(deny).toContain(tool);
      expect(allow).not.toContain(tool);
    }
  });

  it("GivenAnyOtherEntry_WhenBuilt_ThenItCannotSearch", () => {
    for (const step of [...Object.keys(profile.steps), "scout"]) {
      if (step === "refine-search" || step === "spike") continue;
      const { permissions, env } = other(step);
      expect(permissions.allow, step).not.toContain("WebSearch");
      expect(permissions.deny, step).toContain("WebSearch");
      expect(env?.[WEB_SEARCH_CAP_ENV], step).toBeUndefined();
    }
  });

  it("GivenABadCapOrACapOnAnotherStep_WhenBuilt_ThenThrows", () => {
    for (const cap of [0, -1, 1.5, 11, Number.NaN])
      expect(() => search("spike", undefined, cap), String(cap)).toThrow();
    for (const step of ["build", "fix", "refine"])
      expect(() => buildProfile({ profile, step, root: ROOT, webSearchCap: 5 }), step).toThrow(
        /may not search/,
      );
  });

  it("GivenALoosenedEntry_WhenBuilt_ThenThrows", () => {
    const without = (step, tool) => ({
      ...profile.steps[step],
      deny: profile.steps[step].deny.filter((t) => t !== tool),
    });
    for (const step of ["refine-search", "spike"])
      for (const tool of WEB_SEARCH_DENIED)
        expect(() => search(step, without(step, tool)), `${step} ${tool}`).toThrow(/unsafe/);
    expect(() => search("refine-search", without("refine-search", "Bash"))).toThrow(/unsafe/);
    const { sandboxFrom: _from, ...unheld } = profile.steps.spike;
    expect(() => search("spike", unheld)).toThrow(/unsafe spike/);
    const refine = profile.steps.refine;
    expect(() => search("refine", { ...refine, allow: [...refine.allow, "WebSearch"] }, 0)).toThrow(
      /may not search/,
    );
  });

  it("GivenNoEntry_WhenBuilt_ThenThrowsRatherThanRunUnlisted", () => {
    const { spike: _spike, ...steps } = profile.steps;
    expect(() =>
      buildProfile({ profile: { ...profile, steps }, step: "spike", root: ROOT, webSearchCap: 5 }),
    ).toThrow(/needs its own entry/);
  });
});

const call = (id, query, name = "WebSearch") => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input: { query } }] },
});
const answer = (id, content, searchCount) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  tool_use_result: { searchCount },
});
const LINKS = 'Links: [{"title":"Guide","url":"https://vite.dev/guide/"}]';
const REFUSED = "Web search was not performed: this turn's web search budget is used up";
const result = (extra) => ({ type: "result", subtype: "success", result: "Done.", ...extra });

describe("webSearches", () => {
  it("GivenATasksLog_WhenRead_ThenEachCallIsListedOnceWithWhatBecameOfIt", () => {
    const log = [
      call("1", "vite 8 node version"),
      call("1", "vite 8 node version"),
      answer("1", LINKS, 3),
      call("2", "not a search", "Read"),
      call("3", "vite 8 release date"),
      answer("3", REFUSED, 0),
      call("4", undefined),
    ];
    expect(webSearches(log, 5)).toEqual({
      calls: [
        { query: "vite 8 node version", refused: false, searches: 3 },
        { query: "vite 8 release date", refused: true, searches: 0 },
        { query: "(no query)", refused: false, searches: null },
      ],
      omitted: 0,
    });
  });

  it("GivenALongQuery_WhenRead_ThenItIsCutAndSaysHowLongItWas", () => {
    const { calls } = webSearches([call("1", "q".repeat(900))], 5);
    expect(calls[0].query).toMatch(/^q{500}… \(900 characters in all\)$/);
  });

  it("GivenMoreCallsThanTheLimit_WhenRead_ThenRefusedOnesGoFirstAndTheRestAreCounted", () => {
    const refused = Array.from({ length: 30 }, (_, i) => [
      call(`r${i}`, "again"),
      answer(`r${i}`, REFUSED),
    ]).flat();
    const read = webSearches([...refused, call("last", "made"), answer("last", LINKS, 1)], 5);
    expect(read.calls).toEqual([{ query: "made", refused: false, searches: 1 }]);
    expect(read.omitted).toBe(30);
    const many = webSearches(
      Array.from({ length: 25 }, (_, i) => call(`${i}`, "q")),
      5,
    );
    expect(many.calls).toHaveLength(MAX_WEB_SEARCHES);
    expect(many.omitted).toBe(5);
  });

  it("GivenNoCapOrNoLog_WhenRead_ThenNullAndTheReportOmitsThem", () => {
    const log = [call("1", "q"), result()];
    expect(webSearches(log, Number.NaN)).toBeNull();
    expect(webSearches(null, 5)).toBeNull();
    expect(buildReport({ outcome: "success", messages: log })).not.toHaveProperty("webSearches");
  });

  it("GivenACap_WhenTheReportIsBuilt_ThenItCarriesTheSearchesEvenOfAFailedTask", () => {
    const log = [call("1", "q"), result()];
    for (const outcome of ["success", "failure"]) {
      const report = buildReport({ outcome, messages: log, webSearchCap: 5 });
      expect(report.webSearches.calls, outcome).toHaveLength(1);
    }
    expect(
      buildReport({ outcome: "success", messages: [result()], webSearchCap: 5 }).webSearches,
    ).toEqual({ calls: [], omitted: 0 });
  });
});

describe("withFoundPages", () => {
  const found = { claim: "Node 22.", url: "https://vite.dev/guide" };
  const madeUp = { claim: "Node 40.", url: "https://vite.dev/made-up" };

  it("GivenFindings_WhenTheReportIsBuilt_ThenOnlyPagesASearchReturnedStay", () => {
    const output = { summary: "s", webFindings: [found, madeUp, null] };
    const log = [call("1", "q"), answer("1", LINKS, 1), result({ structured_output: output })];
    expect(buildReport({ outcome: "success", messages: log, webSearchCap: 5 }).output).toEqual({
      summary: "s",
      webFindings: [found],
    });
  });

  it("GivenNoSearch_WhenRead_ThenNoFindingStaysAndOtherResultsAreUntouched", () => {
    expect(withFoundPages({ webFindings: [found] }, null).webFindings).toEqual([]);
    expect(withFoundPages(null, [])).toBeNull();
    expect(withFoundPages({ summary: "s" }, [])).toEqual({ summary: "s" });
  });
});
