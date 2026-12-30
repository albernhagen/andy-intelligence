import { expect, type Page } from "@playwright/test";
import { test } from "./test";
import type {
  BaselineConfigItem,
  BaselineConfigView,
  ConfigChange,
  ProjectBaselineStatus,
} from "@andy/contracts";

/**
 * AI-586: Project settings → Platform files config table. Setting an item off asks for a reason, the
 * change shows in Settings changes and reverts there, and a security-floor item is locked (the
 * API refuses it too). The baseline-config and change-log routes are mocked for OPS, so other
 * checks sharing the fake API never see a deviation; the real routes are covered by
 * apps/api/src/baseline-config.test.ts.
 */

const row = (id: string, over: Partial<BaselineConfigItem> = {}): BaselineConfigItem => ({
  kind: "path",
  id,
  group: id.startsWith(".github/workflows/") ? "workflow" : "file",
  state: "follow",
  reason: null,
  floor: false,
  keptAtVersion: null,
  checks: [],
  updatedAt: null,
  ...over,
});

/** A small in-test API: the config, its change log and revert, as the real routes behave. */
async function mockBaseline(page: Page) {
  let items: BaselineConfigItem[] = [
    row(".github/workflows/ci.yml", { checks: ["check"] }),
    row(".github/workflows/secret-scan.yml", { floor: true }),
    row("eslint.preset.js"),
    row("protect-main/deletion", { kind: "rule", group: "rule", floor: true }),
  ];
  let changes: ConfigChange[] = [];
  let skip: string | null = null;
  let requiredChecks: string[] = [];
  const platformChecks = ["check", "e2e"];
  const view = (): BaselineConfigView => ({
    projectId: "ops",
    updatedAt: null,
    autoUpdatePausedUntil: null,
    items,
    catchUps: [
      {
        id: "vitest-isolate-false",
        title: "Share one module graph",
        skipReason: skip,
        updatedAt: null,
      },
    ],
    deviations: items.filter((i) => i.state !== "follow").length,
    floorIgnored: [],
    stale: [],
    requiredChecks,
    platformChecks,
  });
  const log = (diff: ConfigChange["diff"]) => {
    changes = [
      {
        id: `change-${changes.length + 1}`,
        entity: "baseline",
        entityId: "ops",
        projectId: "ops",
        diff,
        actor: "andy",
        reason: "",
        status: "applied",
        createdAt: "2026-11-04T15:00:00.000Z",
        appliedAt: "2026-11-04T15:00:00.000Z",
      } as ConfigChange,
      ...changes,
    ];
  };
  const setSkip = (reason: string | null) => {
    log({ "catchUp:vitest-isolate-false": { from: skip, to: reason } });
    skip = reason;
  };
  const set = (id: string, state: BaselineItemState, reason: string | null) => {
    const before = items.find((i) => i.id === id)!;
    items = items.map((i) => (i.id === id ? { ...i, state, reason } : i));
    const side = (s: BaselineItemState, r: string | null) => ({
      state: s,
      reason: r,
      keptAtVersion: null,
    });
    log({ [`item:${id}`]: { from: side(before.state, before.reason), to: side(state, reason) } });
  };
  await page.route("**/api/projects/ops/baseline-config", (route) =>
    route.fulfill({ json: view() }),
  );
  await page.route("**/api/projects/ops/baseline-config/items", (route) => {
    const body = route.request().postDataJSON() as {
      id: string;
      state: BaselineItemState;
      reason?: string | null;
    };
    if (items.find((i) => i.id === body.id)?.floor) {
      return route.fulfill({
        status: 403,
        json: {
          error: `${body.id} is on the security floor and always follows the platform files`,
        },
      });
    }
    set(body.id, body.state, body.state === "follow" ? null : (body.reason ?? null));
    return route.fulfill({ json: view() });
  });
  await page.route("**/api/projects/ops/baseline-config/required-checks", (route) => {
    const { checks } = route.request().postDataJSON() as { checks: string[] };
    const clash = checks.find((c) => platformChecks.includes(c));
    if (clash) {
      return route.fulfill({
        status: 422,
        json: {
          error: `${clash} is a platform required check already; name a job from ci-project.yml`,
        },
      });
    }
    requiredChecks = checks;
    return route.fulfill({ json: view() });
  });
  await page.route("**/api/projects/ops/baseline-config/catch-up-skips", (route) => {
    const body = route.request().postDataJSON() as { reason: string | null };
    setSkip(body.reason);
    return route.fulfill({ json: view() });
  });
  await page.route("**/api/projects/ops/config-changes?*", (route) =>
    route.fulfill({ json: changes }),
  );
  await page.route("**/api/projects/ops/config-changes", (route) =>
    route.fulfill({ json: changes }),
  );
  await page.route("**/api/projects/ops/config-changes/*/revert", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    const change = changes.find((c) => c.id === id)!;
    const [key, value] = Object.entries(change.diff)[0]!;
    changes = changes.map((c) => (c.id === id ? { ...c, status: "reverted" } : c));
    if (key.startsWith("catchUp:")) setSkip((value as { from: string | null }).from);
    else {
      const from = (value as { from: { state: BaselineItemState; reason: string | null } }).from;
      set(key.slice("item:".length), from.state, from.reason);
    }
    return route.fulfill({ json: { project: {}, reverted: { ...change, status: "reverted" } } });
  });
}

type BaselineItemState = BaselineConfigItem["state"];

test("platform files configuration: off needs a reason, shows as a deviation, and reverts from Settings changes", async ({
  page,
}) => {
  await mockBaseline(page);
  await page.goto("/p/ops/settings#baseline");
  const table = page.getByRole("region", { name: "Platform files configuration" });
  await expect(table.getByText("Follows the platform files")).toBeVisible();

  const eslint = table.getByRole("listitem", { name: "eslint.preset.js" });
  await eslint.getByRole("button", { name: "Off", exact: true }).click();
  const save = eslint.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await eslint.getByLabel("Reason for eslint.preset.js").fill("Uses its own lint config");
  await save.click();
  await expect(eslint.getByText("Uses its own lint config")).toBeVisible();
  await expect(table.getByText("1 deviation")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Settings" }).getByRole("heading", { name: /Platform files/ }),
  ).toContainText("1 deviation");
  await expect(
    page
      .getByRole("navigation", { name: "Settings" })
      .getByRole("link", { name: /Platform files/ }),
  ).toHaveAccessibleName("Platform files 1 deviation");

  await page
    .getByRole("navigation", { name: "Settings" })
    .getByRole("link", { name: "Changes" })
    .click();
  const change = page.getByRole("listitem", { name: "Change change-1" });
  await expect(change).toContainText(
    "Platform file eslint.preset.js: Follow → Off (Uses its own lint config)",
  );
  await change.getByRole("button", { name: "Revert" }).click();
  await expect(change).toContainText("Reverted");

  await page
    .getByRole("navigation", { name: "Settings" })
    .getByRole("link", { name: /Platform files/ })
    .click();
  await expect(table.getByText("Follows the platform files")).toBeVisible();
});

test("platform files configuration: a security-floor item is locked and the API refuses it", async ({
  page,
}) => {
  await mockBaseline(page);
  await page.goto("/p/ops/settings#baseline");
  const table = page.getByRole("region", { name: "Platform files configuration" });
  const floor = table.getByRole("listitem", { name: ".github/workflows/secret-scan.yml" });
  await expect(floor.getByText("Locked")).toBeVisible();
  await expect(floor.getByRole("group", { name: /State of/ })).toHaveCount(0);
  // Turning off a workflow names the required checks it drops.
  const ci = table.getByRole("listitem", { name: ".github/workflows/ci.yml" });
  await ci.getByRole("button", { name: "Off", exact: true }).click();
  await expect(ci.getByText("Drops required check: check")).toBeVisible();

  const refused = await page.evaluate(async () => {
    const res = await fetch("/api/projects/ops/baseline-config/items", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "path",
        id: ".github/workflows/secret-scan.yml",
        state: "off",
        reason: "noisy",
      }),
    });
    return res.status;
  });
  expect(refused).toBe(403);
});

test("platform files configuration: skipping a catch-up needs a reason, logs it, and Don't skip undoes it", async ({
  page,
}) => {
  await mockBaseline(page);
  await page.goto("/p/ops/settings#baseline");
  const table = page.getByRole("region", { name: "Platform files configuration" });
  const catchUp = table.getByRole("listitem", { name: "Share one module graph" });
  await catchUp.getByRole("button", { name: "Skip here" }).click();
  const save = catchUp.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();
  await catchUp.getByLabel("Reason to skip Share one module graph").fill("No vitest here");
  await save.click();
  await expect(catchUp.getByText("Skipped")).toBeVisible();
  await expect(catchUp.getByText("No vitest here")).toBeVisible();
  await expect(save).toBeHidden();

  await page
    .getByRole("navigation", { name: "Settings" })
    .getByRole("link", { name: "Changes" })
    .click();
  await expect(page.getByRole("listitem", { name: "Change change-1" })).toContainText(
    "Platform manual update vitest-isolate-false: skipped (No vitest here)",
  );

  await page
    .getByRole("navigation", { name: "Settings" })
    .getByRole("link", { name: /Platform files/ })
    .click();
  await catchUp.getByRole("button", { name: "Don't skip" }).click();
  await expect(catchUp.getByRole("button", { name: "Skip here" })).toBeVisible();
  await expect(catchUp.getByText("Skipped")).toHaveCount(0);
});

test("platform files configuration: a project adds and removes its own required check; a platform check is refused", async ({
  page,
}) => {
  await mockBaseline(page);
  await page.goto("/p/ops/settings#baseline");
  const table = page.getByRole("region", { name: "Platform files configuration" });
  const input = table.getByLabel("Job name from ci-project.yml");

  await input.fill("check-go");
  await table.getByRole("button", { name: "Add", exact: true }).click();
  const list = table.getByRole("list", { name: "Project required checks" });
  await expect(list.getByText("check-go")).toBeVisible();
  await expect(input).toHaveValue("");

  await input.fill("check");
  await table.getByRole("button", { name: "Add", exact: true }).click();
  await expect(table.getByText(/check is a platform required check already/)).toBeVisible();

  await list.getByRole("button", { name: "Remove check-go" }).click();
  await expect(table.getByText(/None: only the platform's checks must pass/)).toBeVisible();
});

for (const phone of [false, true]) {
  test(`platform files: the settings ticket's link opens with Apply settings in view (${phone ? "phone" : "desktop"})`, async ({
    page,
  }) => {
    // AI-1408: the "settings not applied" ticket links to #baseline; its button must be in view.
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    await mockBaseline(page);
    const repo = "albernhagen/ops";
    const status: ProjectBaselineStatus = {
      connected: true,
      cli: "npx -y github:albernhagen/andy-intelligence files <repo> --ref <sha>",
      catchUps: [],
      catchUpError: null,
      settingsTicket: {
        key: "OPS-9",
        repos: [{ repo, reason: "not done within 3 s (applying platform files abc1234)" }],
      },
      repos: [
        {
          repo,
          state: "read",
          record: { version: "a".repeat(40), updated: "2026-12-29", deployKind: null },
          latest: "a".repeat(40),
          upToDate: true,
          behind: false,
          drift: [],
          deviations: [],
          missingChecks: [],
          appFixable: 0,
          openPr: null,
          readAt: "2026-12-30T00:00:00.000Z",
        },
      ],
    };
    await page.route(/\/api\/projects\/ops\/baseline(\?.*)?$/, (route) =>
      route.fulfill({ json: status }),
    );
    await page.goto("/p/ops/settings#baseline");
    const panel = page.getByRole("region", { name: "GitHub settings not applied" });
    await expect(panel.getByText(/not done within 3 s/)).toBeVisible();
    await expect(panel.getByRole("link", { name: /OPS-9/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Apply settings" })).toBeInViewport();
    // The configuration table comes after the status.
    const table = page.getByRole("region", { name: "Platform files configuration" });
    await expect(table).toBeVisible();
    const [panelBox, tableBox] = await Promise.all([panel.boundingBox(), table.boundingBox()]);
    expect(panelBox!.y).toBeLessThan(tableBox!.y);
  });
}
