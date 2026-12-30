import { afterEach, describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { EffectiveSpendCaps } from "@andy/contracts";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { PlatformMonthLine, SpendUsed, providerRows, spendRows } from "./SpendPanel";

/** AI-257: M10.9: the Paid spend panel on Dashboards. */

const USD = 1_000_000;
const CAPS: EffectiveSpendCaps = {
  per_task: 2 * USD,
  project_daily: 5 * USD,
  project_monthly: 50 * USD,
  global_daily: 10 * USD,
  global_monthly: 100 * USD,
};
const spent = (pd: number, pm: number, gd: number, gm: number) => ({
  project: { dayMicroUsd: pd, monthMicroUsd: pm },
  global: { dayMicroUsd: gd, monthMicroUsd: gm },
});

afterEach(() => window.localStorage.clear());

describe("PlatformMonthLine (AI-1351)", () => {
  const month = {
    month: "2026-12",
    modelsMicroUsd: 6_420_000,
    hostingMicroUsd: 4_700_000,
    hostingReportedAt: "2026-12-29T12:00:00.000Z",
    totalMicroUsd: 11_120_000,
    targetMicroUsd: 20 * USD,
  };

  it("GivenModelsAndHosting_WhenShown_ThenTheTotalAgainstTwentyDollarsWithBothParts", () => {
    render(<PlatformMonthLine platform={month} />);
    const line = screen.getByRole("group", { name: "Platform cost this month" });
    expect(line.textContent).toContain("This month: $11.12 of $20.00");
    expect(line.textContent).toContain("Models $6.42 · Hosting $4.70");
  });

  it("GivenNoHostingReportYet_WhenShown_ThenSaysSoInsteadOfZero", () => {
    render(
      <PlatformMonthLine
        platform={{
          ...month,
          hostingMicroUsd: null,
          hostingReportedAt: null,
          totalMicroUsd: 6_420_000,
        }}
      />,
    );
    expect(screen.getByRole("group", { name: "Platform cost this month" }).textContent).toContain(
      "Hosting not reported yet",
    );
  });

  it("GivenUnknownModelSpend_WhenShown_ThenAtLeastTheHostingFigureNotHostingAsTheMonth", () => {
    render(
      <PlatformMonthLine platform={{ ...month, modelsMicroUsd: null, totalMicroUsd: null }} />,
    );
    const line = screen.getByRole("group", { name: "Platform cost this month" });
    expect(line.textContent).toContain("This month: at least $4.70 of $20.00");
    expect(line.textContent).toContain("Models unknown");
  });
});

describe("spendRows", () => {
  it("GivenTwoProjects_WhenRowsBuilt_ThenOneEachThenAllProjectsFromTheGlobalTotals", () => {
    const rows = spendRows([
      { key: "AI", effective: CAPS, spent: spent(1 * USD, 2 * USD, 3 * USD, 4 * USD) },
      { key: "WEB", effective: { ...CAPS, project_daily: USD }, spent: null },
    ]);
    expect(rows).toEqual([
      { label: "AI", day: 1 * USD, dayCap: 5 * USD, month: 2 * USD, monthCap: 50 * USD },
      { label: "WEB", day: null, dayCap: USD, month: null, monthCap: 50 * USD },
      {
        label: "All projects",
        day: 3 * USD,
        dayCap: 10 * USD,
        month: 4 * USD,
        monthCap: 100 * USD,
      },
    ]);
  });

  it("GivenNoProjectKnowsItsSpend_WhenRowsBuilt_ThenAllProjectsIsUnknownToo", () => {
    expect(spendRows([{ key: "AI", effective: CAPS, spent: null }])[1]).toMatchObject({
      label: "All projects",
      day: null,
      month: null,
    });
  });
});

describe("providerRows", () => {
  it("GivenProviderTotals_WhenRowsBuilt_ThenProvidersWithSpendFirstByMonthAndNoneLeftOut", () => {
    expect(
      providerRows([
        { provider: "claude-sub", dayMicroUsd: 0, monthMicroUsd: 2 * USD },
        { provider: "claude-api", dayMicroUsd: USD, monthMicroUsd: 3 * USD },
      ]),
    ).toEqual([
      { provider: "claude-api", day: USD, month: 3 * USD },
      { provider: "claude-sub", day: 0, month: 2 * USD },
    ]);
  });

  it("GivenUnreadableTotals_WhenRowsBuilt_ThenUnknown", () => {
    expect(providerRows(null)).toBeNull();
  });
});

describe("SpendUsed", () => {
  it.each([
    [1 * USD, 5 * USD, "$1.00 of $5.00(20%)", ""],
    [4 * USD, 5 * USD, "$4.00 of $5.00(80%)", "text-attention"],
    [6 * USD, 5 * USD, "$6.00 of $5.00(100%)", "text-destructive"],
  ])("GivenUsed %s Of %s_WhenShown_ThenAmountsShareAndTone", (used, cap, text, tone) => {
    render(<SpendUsed used={used} cap={cap} label="AI today" />);
    const el = screen.getByLabelText(/^AI today:/);
    expect(el.textContent?.replace(/\s+/g, " ").replace(" (", "(")).toBe(text);
    if (tone) expect(el.className).toContain(tone);
  });

  it("GivenUnknownSpend_WhenShown_ThenUnknownNotZero", () => {
    render(<SpendUsed used={null} cap={5 * USD} label="AI today" />);
    expect(screen.getByText("unknown")).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
  });
});

describe("Paid spend panel", () => {
  it("GivenAProjectWithoutALedger_WhenDashboardsOpen_ThenItsRowAndAllProjectsShowUnknown", async () => {
    const h = renderApp("/p/ai/insights/metrics");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.queryClient.invalidateQueries();
    const panel = await screen.findByRole("region", { name: "Paid spend" }, PAGE_LOAD);
    const row = await within(panel).findByRole("row", { name: /^AI/ }, PAGE_LOAD);
    expect(within(row).getAllByText("unknown")).toHaveLength(2);
    const all = within(panel).getByRole("row", { name: /^All projects/ });
    expect(within(all).getAllByText("unknown")).toHaveLength(2);
    const byProvider = await within(panel).findByRole("group", { name: "By provider" }, PAGE_LOAD);
    expect(within(byProvider).getByText("Spend by provider: unknown.")).toBeTruthy();
  });

  it("GivenNoProjects_WhenDashboardsOpen_ThenAnEmptyStateNotLoadingForever", async () => {
    renderApp("/all/insights/metrics");
    const panel = await screen.findByRole("region", { name: "Paid spend" }, PAGE_LOAD);
    expect(await within(panel).findByText("No projects yet.", {}, PAGE_LOAD)).toBeTruthy();
  });

  it("GivenOneProjectsReadFails_WhenDashboardsOpen_ThenTheOtherStillShowsAndTheFailedOneIsUnknown", async () => {
    const h = renderApp("/all/insights/metrics", {
      beforeFetch: async (request) => {
        if (new URL(request.url).pathname === "/api/projects/web/spend") {
          throw new Error("spend read failed");
        }
      },
    });
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.tracker.createProject({ name: "Website", key: "WEB" });
    await h.queryClient.invalidateQueries();
    const panel = await screen.findByRole("region", { name: "Paid spend" }, PAGE_LOAD);
    const web = await within(panel).findByRole("row", { name: /^WEB/ }, PAGE_LOAD);
    expect(within(web).getAllByText("unknown")).toHaveLength(2);
    expect(within(panel).getByRole("row", { name: /^AI/ })).toBeTruthy();
    expect(within(panel).getByText(/Couldn't read spend for one project/)).toBeTruthy();
  });
});
