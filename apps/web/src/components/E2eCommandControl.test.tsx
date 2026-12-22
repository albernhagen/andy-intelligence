import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";

/** AI-856: the settings page's e2e command row, against the in-process API. */

async function open() {
  const h = renderApp("/p/ai/settings#defaults");
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await h.queryClient.invalidateQueries();
  const list = await screen.findByRole("region", { name: "Defaults" });
  const input = await within(list).findByLabelText<HTMLInputElement>("E2E command");
  const save = within(list).getByRole<HTMLButtonElement>("button", { name: "Save e2e command" });
  return { h, list, input, save };
}

describe("e2e command setting", () => {
  it("GivenNoCommand_WhenThePageOpens_ThenItWarnsAndSaveIsOff", async () => {
    const { list, save } = await open();
    expect(within(list).getByText("e2e command missing")).toBeTruthy();
    expect(save.disabled).toBe(true);
  });

  it("GivenAValidCommand_WhenSaved_ThenTheWarningGoesAndClearingBringsItBack", async () => {
    const { h, list, input, save } = await open();
    await h.user.type(input, "pnpm run test:e2e");
    expect(save.disabled).toBe(false);
    await h.user.click(save);
    await waitFor(async () =>
      expect((await h.tracker.getProject("ai"))?.e2eCommand).toBe("pnpm run test:e2e"),
    );
    await waitFor(() => expect(within(list).queryByText("e2e command missing")).toBeNull());

    const again = await within(list).findByLabelText<HTMLInputElement>("E2E command");
    await h.user.clear(again);
    await h.user.click(within(list).getByRole("button", { name: "Save e2e command" }));
    await waitFor(async () => expect((await h.tracker.getProject("ai"))?.e2eCommand).toBe(""));
    expect(await within(list).findByText("e2e command missing")).toBeTruthy();
  });

  it("GivenShellSyntax_WhenTyped_ThenItShowsAnErrorAndSaveIsOff", async () => {
    const { h, list, input, save } = await open();
    await h.user.type(input, "a; b");
    expect(await within(list).findByRole("alert")).toBeTruthy();
    expect(save.disabled).toBe(true);
  });
});
