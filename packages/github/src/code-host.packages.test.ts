import { describe, expect, it, vi } from "vitest";
import { fakeGitHub, host, installed, json } from "./code-host.fixtures";

describe("proposePackages (AI-1435)", () => {
  const R = "/repos/albernhagen/andy-intelligence";
  const baseSha = "a".repeat(40);
  const proposal = {
    branch: "packages/run1",
    baseSha,
    files: [
      { path: "package.json", content: "{}\n" },
      { path: "pnpm-lock.yaml" as const, content: "packages:\n" },
    ],
    message: "Add zod",
    title: "AI-9: Add zod",
    body: "Why",
  };
  const setup = (status: string) => {
    const commit = vi.fn((_init?: RequestInit) => json(201, { sha: "newcommit" }));
    const fetch = fakeGitHub({
      ...installed,
      [`GET ${R}/compare/${baseSha}...main`]: () =>
        json(200, { status, commits: [], total_commits: 0, files: [] }),
      [`GET ${R}/git/commits/${baseSha}`]: () => json(200, { tree: { sha: "basetree" } }),
      [`POST ${R}/git/trees`]: () => json(201, { sha: "newtree" }),
      [`POST ${R}/git/commits`]: commit,
      [`POST ${R}/git/refs`]: () => json(201, {}),
      [`POST ${R}/pulls`]: () => json(201, { number: 9, html_url: `https://github.com${R}/9` }),
    });
    return { fetch, commit };
  };

  it("GivenABaseOnTheDefaultBranch_WhenProposed_ThenTheCommitSitsOnThatBaseNotTheTip", async () => {
    const { fetch, commit } = setup("ahead");
    const pr = await host(fetch).proposePackages("albernhagen/andy-intelligence", proposal);
    expect(pr).toMatchObject({ number: 9, branch: "packages/run1" });
    expect(JSON.parse(commit.mock.calls[0]![0]!.body as string)).toMatchObject({
      parents: [baseSha],
      message: "Add zod",
    });
  });

  it("GivenABaseOffTheDefaultBranch_WhenProposed_ThenItThrowsBeforeWriting", async () => {
    const { fetch, commit } = setup("diverged");
    await expect(
      host(fetch).proposePackages("albernhagen/andy-intelligence", proposal),
    ).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
  });
});
