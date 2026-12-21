import { describe, expect, it, vi } from "vitest";
import { latestMergedPr, mergedPrSentence } from "./conflict-source";

/** AI-853: the merged PR a conflict likely came from, read from main's squash commits. */
describe("latestMergedPr", () => {
  const range = (titles: string[], complete = true) => ({
    listCommitsBetween: async () => ({
      status: "diverged" as const,
      commits: {
        items: titles.map((title, i) => ({ sha: String(i).repeat(40), title })),
        complete,
      },
    }),
  });

  it("GivenSquashCommitsOnMain_WhenRead_ThenTheNewestMergedPrIsNamed", async () => {
    const host = range(["AI-1: First (#10)", "AI-2: Second (#11)", "chore: no PR"]);
    expect(await latestMergedPr(host, "o/r", "a".repeat(40), "main")).toEqual({
      number: 11,
      title: "AI-2: Second",
    });
  });

  it("GivenNoPrCommitsAnIncompleteRangeOrAFailedRead_WhenRead_ThenNull", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await latestMergedPr(range(["chore: direct"]), "o/r", "a", "main")).toBeNull();
    expect(await latestMergedPr(range(["AI-1: x (#1)"], false), "o/r", "a", "main")).toBeNull();
    const failing = {
      listCommitsBetween: async () => {
        throw new Error("rate limited");
      },
    };
    expect(await latestMergedPr(failing, "o/r", "a", "main")).toBeNull();
  });

  it("GivenAMergedPrOrNone_WhenWorded_ThenOneSentenceOrNothing", () => {
    expect(mergedPrSentence({ number: 9, title: "AI-3: Thing" })).toBe(
      " The latest PR merged into main that the branch lacked: PR #9: AI-3: Thing.",
    );
    expect(mergedPrSentence(null)).toBe("");
    expect(mergedPrSentence(undefined)).toBe("");
  });
});
