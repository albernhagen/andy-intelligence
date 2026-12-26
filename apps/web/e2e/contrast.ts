import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/**
 * AI-1242: WCAG AA text contrast (4.5:1, 3:1 for large text) on the open screen, checked by
 * axe-core's `color-contrast` rule only. Other axe rules, non-text contrast and phone widths are
 * out of scope. It fails like any other check: it is functional, not a screenshot gate (ADR-0176).
 */

/**
 * Elements left out until their follow-up ticket fixes them (Andy, Dec 25: fix shared tokens here,
 * exclude what needs a design change). Each entry names its ticket.
 */
const EXCLUDED: string[] = [
  // Parked milestones on the roadmap are dimmed with `opacity-60`, which takes their text below
  // AA in both themes. Follow-up: AI-1254 (keep parked milestone text readable).
  '[data-milestone][data-status="parked"]',
];

/** One line per failing element: its selector, colours and ratio, so a failure says what to fix. */
async function violations(page: Page): Promise<string[]> {
  let builder = new AxeBuilder({ page }).withRules(["color-contrast"]);
  for (const selector of EXCLUDED) builder = builder.exclude(selector);
  const { violations: found } = await builder.analyze();
  return found.flatMap((v) =>
    v.nodes.map((n) => {
      const data = n.any[0]?.data as
        | {
            fgColor?: string;
            bgColor?: string;
            contrastRatio?: number;
            expectedContrastRatio?: string;
          }
        | undefined;
      return `${n.target.join(" ")}: ${data?.fgColor} on ${data?.bgColor} is ${data?.contrastRatio}:1, needs ${data?.expectedContrastRatio}`;
    }),
  );
}

/** Checks text contrast in light, then switches the page to dark and checks again. */
export async function expectTextContrast(page: Page) {
  expect.soft(await violations(page), "text below WCAG AA contrast (light)").toEqual([]);
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await violations(page), "text below WCAG AA contrast (dark)").toEqual([]);
}
