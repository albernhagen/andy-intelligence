import { describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { readyStory, renderApp } from "@/test/harness";

/**
 * AI-30: every screen the shell reaches has its own URL. Each test loads one URL directly, as a
 * reload or a pasted link does, and checks that the screen renders and the URL stays.
 */

async function load(path: string) {
  const h = renderApp(path);
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  const t = await h.service.create("ai", readyStory, "andy");
  await h.service.ask("ai", t.id, { text: "Which layout?" }, "agent");
  await h.queryClient.invalidateQueries();
  return h;
}

const pathname = (h: Awaited<ReturnType<typeof load>>) => h.router.state.location.pathname;

describe("a URL for every page", () => {
  it.each([
    ["/all/inbox", "Which layout?"],
    ["/p/ai/inbox", "Which layout?"],
    ["/p/ai", "Backlog"],
    ["/all/board", "A board shows one project. Pick one:"],
    // The ticket panel (AI-29): its heading splits key and title, so check the description.
    ["/p/ai/t/AI-1", "Andy can't see tickets."],
    ["/p/ai/settings", "AI: Andy Intelligence settings"],
    ["/projects/new", "Add project"],
    ["/settings/github", "GitHub"],
  ])("GivenTheUrl %s_WhenLoadedDirectly_ThenItsScreenOpensThere", async (path, text) => {
    const h = await load(path);
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
    expect(pathname(h)).toBe(path);
  });

  it("GivenTheGitHubCallbackUrl_WhenLoadedDirectly_ThenItsScreenOpensThere", async () => {
    const h = await load("/settings/github/callback?code=x&state=y");
    expect(await screen.findByText(/didn.t come from your "Connect GitHub" click/)).toBeTruthy();
    expect(pathname(h)).toBe("/settings/github/callback");
  });

  it("GivenARememberedProject_WhenTheBaseUrlLoads_ThenItRedirectsToThatProjectsInbox", async () => {
    window.localStorage.setItem("andy.scope", "p:ai");
    const h = await load("/");
    await waitFor(() => expect(pathname(h)).toBe("/p/ai/inbox"));
    // In its list row and in the picked ticket's detail (AI-371).
    expect(await screen.findAllByText("Which layout?")).toHaveLength(2);
  });

  it.each([
    ["/p/ai/settings/baseline", "baseline"],
    ["/p/ai/settings/Routing", "models"],
    ["/p/ai/settings/nope", "automation"],
  ])("GivenTheSectionPath %s_WhenLoaded_ThenItRedirectsToTheSettingsHash", async (path, hash) => {
    const h = await load(path);
    await waitFor(() => expect(pathname(h)).toBe("/p/ai/settings"));
    expect(h.router.state.location.hash).toBe(hash);
  });

  it("GivenAllProjectsUrl_WhenLoadedDirectly_ThenItRedirectsToTheAllProjectsInbox", async () => {
    const h = await load("/all");
    await waitFor(() => expect(pathname(h)).toBe("/all/inbox"));
  });
});
