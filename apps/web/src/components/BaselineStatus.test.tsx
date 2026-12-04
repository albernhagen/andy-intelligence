import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";

/** AI-496: project settings → Baseline: version, drift and Open update PR. */

const SOURCE = "albernhagen/andy-intelligence";
const TARGET = "albernhagen/web";
const ROOT = path.resolve(import.meta.dirname, "../../../..");

/** The manifest and its sources as this checkout has them. */
function sourceFiles(): Map<string, string> {
  const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
  const manifest = JSON.parse(read("platform/baseline/manifest.json")) as Record<
    string,
    { from: string }[] | string
  >;
  const files = new Map([
    ["platform/baseline/manifest.json", read("platform/baseline/manifest.json")],
  ]);
  for (const key of ["managed", "lines", "seed", "starter"]) {
    for (const f of manifest[key] as { from: string }[]) files.set(f.from, read(f.from));
  }
  return files;
}

async function open() {
  const h = renderApp("/p/web/settings#baseline", { githubConnected: true });
  h.codeHost.install({
    fullName: TARGET,
    defaultBranch: "main",
    private: false,
    url: `https://github.com/${TARGET}`,
  });
  h.codeHost.repoFiles.set(SOURCE, sourceFiles());
  h.codeHost.repoFiles.set(TARGET, new Map([["package.json", "{}\n"]]));
  await h.tracker.createProject({ name: "Web", key: "WEB", repos: [SOURCE, TARGET] });
  await h.queryClient.invalidateQueries();
  return h;
}

describe("baseline settings", () => {
  it("GivenARepoWithoutTheBaseline_WhenOpened_ThenDriftIsListedAndTheUpdatePrOpens", async () => {
    const h = await open();
    const drift = within(
      await screen.findByRole("list", { name: `${TARGET} drift` }, { timeout: 5000 }),
    );
    expect(drift.getByText("lefthook.yml")).toBeTruthy();
    expect(drift.getByText(".github/workflows/ci.yml")).toBeTruthy();
    expect(screen.getByText(/baseline's own repo/)).toBeTruthy();
    expect(screen.getByText(/no \.andy\/baseline\.json/)).toBeTruthy();
    // ADR-0202: the App writes workflows too, so no CLI command is shown.
    expect(screen.queryByText(new RegExp(`files ${TARGET} --ref `))).toBeNull();
    expect(screen.getByText(/opens this PR on its own/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open update PR" }));
    await waitFor(() => expect(screen.getByText(/PR #\d+ opened/)).toBeTruthy());
    const { proposal } = h.codeHost.baselineProposals[0]!;
    expect(proposal.files.map((f) => f.path)).toContain("lefthook.yml");
    expect(proposal.files.map((f) => f.path)).toContain(".github/workflows/ci.yml");
  });
});
