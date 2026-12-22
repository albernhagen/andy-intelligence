import { test } from "./test";
import { expect } from "./screen-expect";
import { openScreen, prepareScreen } from "./open-screen";
import { expectPageFits, expectTouchTargets } from "./phone";
import { SCREENS } from "./screens";

/**
 * AI-739: the Product and Architecture pages on the reading layout, with the sections read served
 * (doc-page-fixtures.ts): the brief leads, the outline jumps to a section, long content folds,
 * folders are rows, an empty section says what fills it. AI-1010: feature docs as rows with a
 * filter, the glossary as its terms.
 */

const product = SCREENS.find((s) => s.name === "product")!;
const architecture = SCREENS.find((s) => s.name === "architecture")!;

test.describe("desktop", () => {
  test("product: the brief leads, the outline jumps, features fold", async ({ page }) => {
    await openScreen(page, product);
    await expect(page.getByRole("heading", { level: 2, name: "Product" })).toBeVisible();
    const main = page.getByRole("navigation", { name: "Main" });
    await expect(main.getByRole("link", { name: "Product" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const outline = page.getByRole("navigation", { name: "Sections" });
    await expect(outline.getByText("Brief · agents read this")).toBeVisible();
    await outline.getByRole("link", { name: "Glossary" }).click();
    await expect(page).toHaveURL(/\/p\/ai\/product#glossary$/);
    await expect(outline.getByRole("link", { name: "Glossary" })).toHaveAttribute(
      "aria-current",
      "location",
    );

    const users = page.getByRole("region", { name: "Users" });
    await expect(users.getByRole("link", { name: "PR #731" })).toHaveAttribute(
      "href",
      "https://github.com/albernhagen/andy-intelligence/pull/731",
    );
    await expect(
      page
        .getByRole("region", { name: "Overview and vision" })
        .getByRole("button", { name: "Edit" }),
    ).toBeVisible();

    const features = page.getByRole("region", { name: "Features" });
    const showAll = features.getByRole("button", { name: "Show all (10 rows)" });
    await expect(showAll).toHaveAttribute("aria-expanded", "false");
    await showAll.click();
    await expect(features.getByRole("link", { name: "Weekly reviews" })).toBeVisible();
    await expect(features).toContainText("How it works: A weekly look at drift in the docs.");
    await expect(features).toContainText("How to use: Runs on its own.");
    // A doc without a title line is listed by file name, marked.
    const notes = features.getByRole("listitem").filter({ hasText: "notes.md" });
    await expect(notes).toContainText("Not in the expected format");
    await expect(features).toContainText(
      "Left out, couldn't be read or parsed: docs/features/new.md.",
    );
    // The choice is remembered in this browser.
    await page.reload();
    await expect(
      page.getByRole("region", { name: "Features" }).getByRole("button", { name: "Show less" }),
    ).toBeVisible();

    const filter = page.getByRole("searchbox", { name: "Filter features" });
    await filter.fill("drift");
    await expect(page.getByRole("list", { name: "Features" }).getByRole("listitem")).toHaveCount(1);
    await filter.fill("nothing like this");
    await expect(page.getByRole("region", { name: "Features" })).toContainText(
      'No feature mentions "nothing like this".',
    );

    const glossary = page.getByRole("region", { name: "Glossary" });
    await expect(glossary.getByRole("heading", { level: 4 })).toHaveText(["Planning", "Merging"]);
    await expect(glossary.locator("dt")).toHaveText(["Ticket", "Epic", "Merge queue"]);
    await expect(glossary).toContainText("One unit of work: a feature, chore or bug.");

    await expect(page.getByRole("region", { name: "Open questions" })).toContainText(
      "What is still undecided about the product?",
    );
  });

  test("product: a section's own URL opens at that section", async ({ page }) => {
    await prepareScreen(page, product);
    await page.goto("/p/ai/product#glossary");
    const glossary = page.getByRole("region", { name: "Glossary" });
    await expect(glossary).toBeInViewport();
    await expect(
      page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Glossary" }),
    ).toHaveAttribute("aria-current", "location");
  });

  test("architecture: what agents read leads, decisions newest first", async ({ page }) => {
    await openScreen(page, architecture);
    const headings = page.locator("section[aria-labelledby] h3");
    await expect(headings.nth(0)).toHaveText("Overview");
    await expect(headings.nth(1)).toHaveText("Constraints and quality bar");
    await expect(page.getByRole("region", { name: "Constraints and quality bar" })).toContainText(
      "by the weekly review",
    );
    await expect(
      page.getByRole("list", { name: "Decisions" }).getByRole("link").first(),
    ).toHaveText("0272 product and architecture sections");
    await expect(page.getByRole("link", { name: "Edit brief" })).toHaveCount(0);
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("phone product fits; the outline is behind Sections", async ({ page }) => {
    await openScreen(page, product);
    await expect(page.getByRole("navigation", { name: "Sections" })).toBeHidden();
    await page.getByRole("button", { name: "Sections", exact: true }).click();
    await page.getByRole("menuitem", { name: "Features" }).click();
    await expect(page).toHaveURL(/#features$/);
    await expectPageFits(page);
    await expectTouchTargets(page.getByRole("region", { name: "Features" }));
    await expect(
      page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Product" }),
    ).toHaveAttribute("aria-current", "page");
  });
});
