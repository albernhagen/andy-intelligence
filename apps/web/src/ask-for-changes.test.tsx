import { describe, expect, it } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { InMemoryChatModel } from "@andy/contracts";
import { renderApp } from "@/test/harness";
import { PAGE_LOAD } from "@/test/timeouts";

/**
 * AI-742: Ask for changes, the chat box at the bottom of the Product and Architecture pages,
 * against the in-process API, the fake model and the fake GitHub host.
 */

const REPO = "albernhagen/andy-intelligence";
const usage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};

async function open(chatModel?: InMemoryChatModel) {
  const h = renderApp("/", { githubConnected: true, ...(chatModel ? { chatModel } : {}) });
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  h.codeHost.files.set("docs/product/users.md", "Andy only.\n");
  await h.router.navigate({ href: "/p/ai/product" });
  const bar = await screen.findByRole("region", { name: "Ask for changes" }, PAGE_LOAD);
  return { h, bar };
}

const ask = (bar: HTMLElement, text: string) => {
  fireEvent.change(within(bar).getByRole("textbox", { name: "Ask for changes" }), {
    target: { value: text },
  });
  fireEvent.click(within(bar).getByRole("button", { name: "Send" }));
};

describe("ask for changes", () => {
  it("GivenChatOn_WhenAndyAsks_ThenTheReplyAndTheProposedEditShowWithKeepChangeItDiscard", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Rewrote Users."],
      usage,
      toolInput: { edits: [{ sectionId: "product.users", markdown: "Clinic managers." }] },
    });
    const { h, bar } = await open(model);
    ask(bar, "rewrite Users for clinic managers");
    expect(await within(bar).findByText("Rewrote Users.", {}, PAGE_LOAD)).toBeTruthy();
    const edits = within(bar).getByRole("list", { name: "Proposed edits" });
    expect(within(edits).getByText("Drafted by chat, not planned")).toBeTruthy();
    expect(within(edits).getByRole("button", { name: "Keep" })).toBeTruthy();
    expect(within(edits).getByRole("button", { name: "Discard" })).toBeTruthy();
    fireEvent.click(within(edits).getByRole("button", { name: "Change it" }));
    expect(
      within(bar).getByRole<HTMLTextAreaElement>("textbox", { name: "Ask for changes" }).value,
    ).toBe("Change Users: ");
    const project = (await h.tracker.getProject("ai"))!;
    expect(project.pendingSectionChanges[0]).toMatchObject({
      sectionId: "product.users",
      source: "chat",
    });
  });

  it("GivenAFailedTurn_WhenAndyAsks_ThenTheBarSaysWhy", async () => {
    const { bar } = await open(new InMemoryChatModel({ status: 500, reason: "overloaded" }));
    ask(bar, "rewrite Users");
    expect(await within(bar).findByRole("alert", {}, PAGE_LOAD)).toBeTruthy();
    expect(within(bar).getByRole("alert").textContent).toMatch(/^The reply failed: /);
  });

  it("GivenChatOff_WhenThePageOpens_ThenTheBarSaysWhyAndTheBoxIsOff", async () => {
    const { bar } = await open();
    expect(await within(bar).findByText(/^Chat is off: /, {}, PAGE_LOAD)).toBeTruthy();
    expect(
      within(bar).getByRole<HTMLTextAreaElement>("textbox", { name: "Ask for changes" }).disabled,
    ).toBe(true);
  });
});
