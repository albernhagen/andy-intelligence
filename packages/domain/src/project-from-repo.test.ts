import { describe, expect, it } from "vitest";
import {
  newRepoUrl,
  projectKeyFromRepo,
  projectNameFromRepo,
  repoChoices,
} from "./project-from-repo";

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});

describe("project from repo (AI-562)", () => {
  it.each([
    ["albernhagen/andy-intelligence", "Andy Intelligence", "AI"],
    ["albernhagen/medi", "Medi", "MEDI"],
    ["albernhagen/website", "Website", "WEBS"],
    ["a/trail_log.app", "Trail Log App", "TLA"],
    ["a/myCoolApp", "My Cool App", "MCA"],
    ["a/2048-game", "2048 Game", "G"],
    ["a/x", "X", "X"],
    ["a/a-b-c-d-e-f-g-h-i-j-k-l", "A B C D E F G H I J K L", "ABCDEFGHIJ"],
  ])("GivenRepo_%s_ThenNameAndKeyAreDerived", (fullName, name, key) => {
    expect(projectNameFromRepo(fullName)).toBe(name);
    expect(projectKeyFromRepo(fullName)).toBe(key);
    expect(key).toMatch(/^[A-Z][A-Z0-9]{0,9}$/);
  });

  it("GivenARepoNameWithNoLetters_ThenTheKeyStillValid", () => {
    expect(projectKeyFromRepo("a/123")).toBe("P");
    expect(projectKeyFromRepo("a/---")).toBe("P");
    expect(projectNameFromRepo("a/---")).toBe("---");
  });

  it("GivenATakenKey_ThenTheLowestFreeDigitSuffixIsUsed", () => {
    expect(projectKeyFromRepo("a/andy-intelligence", ["AI"])).toBe("AI2");
    expect(projectKeyFromRepo("a/andy-intelligence", ["ai", "AI2"])).toBe("AI3");
    expect(projectKeyFromRepo("a/a-b-c-d-e-f-g-h-i-j", ["ABCDEFGHIJ"])).toBe("ABCDEFGHI2");
  });

  it("GivenOwnerAndName_ThenTheNewRepoLinkPrefillsThemAsPublic", () => {
    expect(newRepoUrl("albernhagen", "trail-log")).toBe(
      "https://github.com/new?owner=albernhagen&name=trail-log&visibility=public",
    );
    expect(newRepoUrl(null)).toBe("https://github.com/new?visibility=public");
  });

  it("GivenInstalledRepos_ThenEachSaysWhoOwnsItAndSuggestsAFreeKey", () => {
    const choices = repoChoices(
      [repo("albernhagen/andy-intelligence"), repo("albernhagen/art-inventory")],
      [{ key: "AI", repos: ["Albernhagen/Andy-Intelligence"] }],
    );
    expect(choices.map((c) => [c.fullName, c.project, c.suggested.key])).toEqual([
      ["albernhagen/andy-intelligence", "AI", "AI2"],
      ["albernhagen/art-inventory", null, "AI2"],
    ]);
    expect(choices[1]?.suggested.name).toBe("Art Inventory");
  });
});
