import { test } from "./test";
import { expect } from "./screen-expect";
import { openScreen } from "./open-screen";
import { SCREENS } from "./screens";
import { expectPageFits, expectTouchTargets } from "./phone";
import { expectTextContrast } from "./contrast";

/**
 * AI-366: every screen in src/router.tsx (e2e/screens.ts) at 1280×800 and 390×844, and the shell,
 * screens marked `dark` also dark, at both widths (AI-379). Every phone case checks fit and 44 px targets. Viewport-sized images, so each is the first screen
 * Andy sees; the other specs keep the full-page and state-specific images. The desktop case also
 * checks WCAG AA text contrast in light and dark (AI-1242), after its image, so it adds no page load.
 */

const PHONE = { width: 390, height: 844 };
const open = openScreen;

for (const screen of SCREENS) {
  test(`screen ${screen.route} at desktop`, async ({ page }) => {
    await open(page, screen);
    await expect(page).toShowScreen(`screen-${screen.name}.png`);
    await expectTextContrast(page);
  });

  // AI-379: every screen fits 390 px and every control is a 44 px target, shell included.
  test(`screen ${screen.route} on a phone`, async ({ page }) => {
    await page.setViewportSize(PHONE);
    await open(page, screen);
    await expectPageFits(page);
    await expectTouchTargets(page.locator("body"));
    await expect(page).toShowScreen(`phone-screen-${screen.name}.png`);
  });

  if (screen.dark) {
    test(`screen ${screen.route} dark`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: "dark" });
      await open(page, screen);
      await expect(page).toShowScreen(`screen-${screen.name}-dark.png`);
    });

    test(`screen ${screen.route} dark on a phone`, async ({ page }) => {
      await page.setViewportSize(PHONE);
      await page.emulateMedia({ colorScheme: "dark" });
      await open(page, screen);
      await expectPageFits(page);
      await expectTouchTargets(page.locator("body"));
      await expect(page).toShowScreen(`phone-screen-${screen.name}-dark.png`);
    });
  }
}

test("shell: project picker open, dark", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(
    page,
    SCREENS.find((s) => s.name === "inbox")!,
  );
  await page.getByRole("button", { name: /^OPS Ops/ }).click();
  await expect(page.getByRole("menuitem", { name: /Add project/ })).toBeVisible();
  await expect(page).toShowScreen("screen-shell-dark.png");
});
