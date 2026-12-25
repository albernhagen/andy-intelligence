import { defineConfig } from "@playwright/test";

const PORT = 4174;
const CI = !!process.env.CI;

/**
 * Browser checks (ADR-0059: Visual checks): every screen against the real API over seeded
 * fakes. What a spec asserts about behaviour is the gate. `toHaveScreenshot` is skipped unless
 * SCREENSHOT_COMPARE=1, which only CI sets: it renders a PR and its base and shows the screens
 * that differ in the PR description, and never fails on one (AI-464, ADR-0176).
 */
export default defineConfig({
  testDir: "e2e",
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}{ext}",
  outputDir: "test-results",
  // Workers share the one app server and its seeded fake API (AI-402), so a check must not change
  // that API's state: intercept writes with page.route (e2e/phone-quota.spec.ts). CI runs the
  // whole suite in one job, one worker per core of its 4-core runner (AI-554).
  workers: CI ? 4 : 2,
  // Tests of one file may run on different workers, so no test may rely on another having run
  // first.
  fullyParallel: true,
  retries: 0,
  forbidOnly: CI,
  ignoreSnapshots: process.env.SCREENSHOT_COMPARE !== "1",
  timeout: 30_000,
  // Cap the whole run (ADR-0028): a hung browser can't hold a CI runner.
  globalTimeout: 8 * 60_000,
  reporter: CI
    ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : "list",
  expect: { toHaveScreenshot: { animations: "disabled", caret: "hide" } },
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    browserName: "chromium",
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    colorScheme: "light",
    // No motion while capturing (AI-406): the ticket panel's 180 ms slide-in (Web Animations, not
    // CSS) was sometimes caught a frame early, 8 pixels off at its edge. The app honours reduced
    // motion everywhere (index.css, useSlideIn, DragPreview), so nothing starts animating.
    reducedMotion: "reduce",
  },
  // Locally the dev server, so specs see edits. CI serves a prebuilt copy of the app (vite build,
  // then vite preview with the same fake API): the dev server transformed every module on each
  // page load, and the suite took about 3 times as long (AI-554).
  webServer: {
    command: CI
      ? `node ../../scripts/gen-exports.mjs && vite build --config e2e/vite.config.ts && vite preview --config e2e/vite.config.ts --port ${PORT} --strictPort`
      : `node ../../scripts/gen-exports.mjs && vite --config e2e/vite.config.ts --port ${PORT} --strictPort`,
    // An API route, not the page (AI-1231): the fake API loads and seeds on its first request,
    // about 4 s cold, so waiting on `/` let the first tests' 5 s expects time out. 401 counts as up.
    url: `http://127.0.0.1:${PORT}/api/me`,
    reuseExistingServer: !CI,
    timeout: 60_000,
  },
});
