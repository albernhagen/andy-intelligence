import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";

/** AI-685: the Agent checks row shows checks detected from the repo until the owner saves their own. */

const GO = ["go vet ./...", "go test ./...", "go build ./..."];

async function open(detected: string[] | null) {
  const h = renderApp("/p/ai/settings#defaults");
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  if (detected) {
    await h.tracker.updateProject("ai", {
      detectedChecks: {
        repo: "acme/ai",
        commands: detected,
        readFailed: false,
        at: "2026-12-01T00:00:00.000Z",
      },
    });
  }
  await h.queryClient.invalidateQueries();
  const list = await screen.findByRole("region", { name: "Defaults" });
  const input = await within(list).findByLabelText<HTMLTextAreaElement>("Agent checks");
  return { h, list, input };
}

describe("agent checks setting", () => {
  it("GivenNothingDetected_WhenThePageOpens_ThenTheDefaultChecksAreThePlaceholder", async () => {
    const { list, input } = await open(null);
    expect(input.placeholder).toContain("pnpm run --if-present lint");
    expect(within(list).queryByText(/Detected from the repo/)).toBeNull();
  });

  it("GivenGoChecksDetected_WhenThePageOpens_ThenItShowsThemAsDetected", async () => {
    const { list, input } = await open(GO);
    expect(input.placeholder).toBe(GO.join("\n"));
    expect(within(list).getByText(/Detected from the repo: `go vet \.\/\.\.\.`/)).toBeTruthy();
  });

  it("GivenGoChecksDetected_WhenTheOwnerSavesTheirOwn_ThenTheDetectedNoteGoes", async () => {
    const { h, list, input } = await open(GO);
    await h.user.type(input, "make check");
    await h.user.click(within(list).getByRole("button", { name: "Save checks" }));
    await waitFor(async () =>
      expect((await h.tracker.getProject("ai"))?.checkCommands).toEqual(["make check"]),
    );
    // The row remounts with the saved list (its key); the old one may linger while it leaves.
    await waitFor(() => {
      const box = within(list).getAllByLabelText<HTMLTextAreaElement>("Agent checks").at(-1)!;
      expect(box.placeholder).toBe("make check");
      expect(within(box.parentElement!).queryByText(/Detected from the repo/)).toBeNull();
    });
  });
});
