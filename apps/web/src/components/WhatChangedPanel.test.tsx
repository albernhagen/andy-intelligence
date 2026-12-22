import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { SECTION_MAP_PATH } from "@andy/domain";
import type { ReleaseNote } from "@andy/contracts";
import { renderApp } from "@/test/harness";
import { PAGE_LOAD } from "@/test/timeouts";

/**
 * AI-784: What changed on Insights' State view, and the marks and unread strip on the Product
 * page, against the in-process API and its release notes.
 */

const LOOKED = "andy.whatChanged.looked.ai";
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

const note = (n: number, over: Partial<ReleaseNote>): ReleaseNote => ({
  id: `pr-${n}`,
  projectId: "ai",
  prNumber: n,
  prUrl: `https://github.com/albernhagen/andy-intelligence/pull/${n}`,
  prTitle: `PR ${n}`,
  ticketKey: null,
  ticketTitle: null,
  risk: null,
  mergedAt: daysAgo(1),
  mergedBy: null,
  mergedByMode: null,
  source: "note",
  whatChanged: `Change ${n}`,
  howItWorks: `How ${n} works`,
  needsYou: null,
  links: [],
  drift: false,
  codeLines: null,
  recordedAt: daysAgo(1),
  ...over,
});

const link = (kind: "product" | "architecture", path: string) => ({
  kind,
  path,
  url: `https://github.com/albernhagen/andy-intelligence/blob/main/${path}`,
});

const productNote = note(1, { links: [link("product", "docs/product/brief.md")] });
const techNote = note(2, { links: [link("architecture", "docs/architecture/rules.md")] });

beforeEach(() => localStorage.clear());

describe("what changed on Insights' State view", () => {
  it("GivenAProductAndATechMerge_WhenStateOpens_ThenTwoGroupsAndLastLookedMoves", async () => {
    const h = renderApp("/");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.releaseNotes.put(productNote);
    await h.releaseNotes.put(techNote);
    await h.router.navigate({ href: "/p/ai/insights" });

    const product = await screen.findByRole("list", { name: "Product changes" }, PAGE_LOAD);
    expect(within(product).getByRole("link", { name: "Change 1" })).toBeTruthy();
    expect(within(product).getByText("How 1 works")).toBeTruthy();
    const tech = screen.getByRole("list", { name: "Tech changes" });
    expect(within(tech).getByRole("link", { name: "Change 2" })).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem(LOOKED)).not.toBeNull());
  });

  it("GivenTheReadFails_WhenStateOpens_ThenLastLookedStaysSoTheNextVisitStillListsThem", async () => {
    const h = renderApp("/", {
      beforeFetch: async (req) => {
        if (req.url.includes("/whats-new")) throw new Error("offline");
      },
    });
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.router.navigate({ href: "/p/ai/insights" });

    const panel = await screen.findByRole("region", { name: "What changed" }, PAGE_LOAD);
    await waitFor(
      () => expect(within(panel).queryByText("Reading merged changes…")).toBeNull(),
      PAGE_LOAD,
    );
    expect(within(panel).queryByRole("list", { name: "Product changes" })).toBeNull();
    expect(localStorage.getItem(LOOKED)).toBeNull();
  });
});

describe("what changed on the Product page", () => {
  const map = JSON.stringify({
    sections: { "product.users": "docs/product/brief.md#users" },
  });
  const brief = ["# Brief", "## Users", "Andy, a staff engineer."].join("\n");

  it("GivenASectionChangedSinceLastLooked_WhenThePageOpens_ThenTheStripCountsAndPressingTheMarkClearsIt", async () => {
    localStorage.setItem(LOOKED, daysAgo(3));
    const h = renderApp("/", { githubConnected: true });
    await h.tracker.createProject({
      name: "Andy Intelligence",
      key: "AI",
      repos: ["albernhagen/andy-intelligence"],
    });
    h.codeHost.files.set(SECTION_MAP_PATH, map);
    h.codeHost.files.set("docs/product/brief.md", brief);
    await h.releaseNotes.put(productNote);
    await h.releaseNotes.put(techNote);
    await h.router.navigate({ href: "/p/ai/product" });

    const strip = await screen.findByRole("status", { name: "Unread changes" }, PAGE_LOAD);
    expect(strip.textContent).toContain("Since you last looked: 1 product change, 1 tech change");
    expect(within(strip).getByRole("link", { name: "See what changed" })).toBeTruthy();

    const users = screen.getByRole("region", { name: "Users" });
    const mark = await within(users).findByRole("button", { name: /^Changed / }, PAGE_LOAD);
    fireEvent.click(mark);
    await waitFor(() =>
      expect(within(users).queryByRole("button", { name: /^Changed / })).toBeNull(),
    );
    expect(localStorage.getItem("andy.whatChanged.seen.ai.product.users")).not.toBeNull();
  });
});
