import { describe, expect, it } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import { InMemoryChatModel } from "@andy/contracts";
import { renderApp } from "@/test/harness";
import { PAGE_LOAD } from "@/test/timeouts";
import { anchorFromPath } from "@/lib/item-chat";

/**
 * AI-645: Chat with Andy Intelligence, the header's Chat button and its drawer, against the
 * in-process API and the fake model.
 */

const usage = {
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};

describe("anchorFromPath", () => {
  it("GivenEachPage_ThenTheDrawerAnchorsOnItsItemElseTheProject", () => {
    expect(anchorFromPath("/p/ai/t/AI-7")).toEqual({ projectId: "ai", anchor: "ticket:AI-7" });
    expect(anchorFromPath("/p/ai/runs/r_1")).toEqual({ projectId: "ai", anchor: "run:r_1" });
    expect(anchorFromPath("/p/ai/m/m1")).toEqual({ projectId: "ai", anchor: "milestone:m1" });
    expect(anchorFromPath("/p/ai/board/list")).toEqual({ projectId: "ai", anchor: "project" });
    expect(anchorFromPath("/p/ai")).toEqual({ projectId: "ai", anchor: "project" });
    expect(anchorFromPath("/all/inbox")).toBeNull();
  });
});

describe("chat drawer", () => {
  it("GivenATicketPage_WhenAndyOpensChatAndSends_ThenTheReplyShowsOnThatTicketsConversation", async () => {
    const model = new InMemoryChatModel({ chunks: ["It failed on the sandbox."], usage });
    const h = renderApp("/", { chatModel: model });
    const project = await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const ticket = await h.tracker.createTicket(project.id, { title: "Add login" }, "andy");
    await h.router.navigate({ href: `/p/ai/t/${ticket.key}` });
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }, PAGE_LOAD));
    const drawer = await screen.findByRole("dialog", { name: "Chat with Andy Intelligence" });
    expect(await within(drawer).findByText(`${ticket.key}: Add login`, {}, PAGE_LOAD)).toBeTruthy();

    fireEvent.change(within(drawer).getByRole("textbox", { name: "Message" }), {
      target: { value: "why did it fail?" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "Send" }));
    expect(
      await within(drawer).findByText("It failed on the sandbox.", {}, PAGE_LOAD),
    ).toBeTruthy();
    expect(String(model.calls[0]!.messages.at(-1)!.content)).toContain("Add login");
    expect(within(drawer).getByRole("button", { name: "Start over" })).toBeTruthy();

    // Clearing the chip talks about the project: its own, empty conversation.
    fireEvent.click(within(drawer).getByRole("button", { name: "Talk about the project instead" }));
    expect(await within(drawer).findByText("AI: Andy Intelligence", {}, PAGE_LOAD)).toBeTruthy();
    expect(within(drawer).queryByText("It failed on the sandbox.")).toBeNull();
  });

  it("GivenTheChatProposesAnAction_WhenAndyConfirms_ThenItRunsAndTheCardSaysDone", async () => {
    const model = new InMemoryChatModel({ chunks: ["Comment the cause."], usage });
    const h = renderApp("/", { chatModel: model });
    const project = await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const ticket = await h.tracker.createTicket(project.id, { title: "Add login" }, "andy");
    model.answer = {
      chunks: ["Comment the cause."],
      usage,
      toolInput: {
        actions: [
          {
            tool: "comment_ticket",
            args: { ticket: ticket.key, body: "Sandbox blocked Go" },
            why: "Records why it failed.",
          },
        ],
      },
    };
    await h.router.navigate({ href: `/p/ai/t/${ticket.key}` });
    fireEvent.click(await screen.findByRole("button", { name: "Chat" }, PAGE_LOAD));
    const drawer = await screen.findByRole("dialog", { name: "Chat with Andy Intelligence" });
    fireEvent.change(await within(drawer).findByRole("textbox", { name: "Message" }, PAGE_LOAD), {
      target: { value: "what now?" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "Send" }));

    const card = await within(drawer).findByLabelText("Proposed action", {}, PAGE_LOAD);
    expect(within(card).getByText(`Comment on ${ticket.key}`)).toBeTruthy();
    expect(within(card).getByText("Records why it failed.")).toBeTruthy();
    expect(within(card).getByText(/Sandbox blocked Go/)).toBeTruthy();
    // Nothing ran yet.
    const comments = async () =>
      (await h.tracker.listEvents(project.id, ticket.id)).filter((e) => e.kind === "comment");
    expect(await comments()).toHaveLength(0);

    fireEvent.click(within(card).getByRole("button", { name: "Confirm" }));
    expect(await within(card).findByText(/^Done/, {}, PAGE_LOAD)).toBeTruthy();
    expect((await comments()).map((c) => c.body)).toEqual(["Sandbox blocked Go"]);
  });
});
