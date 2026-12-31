#!/usr/bin/env node
// Runs inside the sandbox, from probe.sh (AI-1469): opens one page in the Chromium the executor
// installed, with the repo's own Playwright.
//   browser-probe.mjs localhost   serves a page on 127.0.0.1, reads its text, saves a screenshot
//   browser-probe.mjs <url>       opens an outside page: the sandbox must refuse it
import { createServer } from "node:http";
import { createRequire } from "node:module";

const target = process.argv[2];
const { chromium } = createRequire(`${process.cwd()}/apps/web/package.json`)("@playwright/test");
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  if (target === "localhost") {
    const server = createServer((_, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<h1>sandbox lab</h1>");
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const text = await page.locator("h1").innerText();
    const shot = await page.screenshot({ path: ".sandbox-lab-out/browser.png" });
    server.close();
    if (text !== "sandbox lab" || shot.length < 1000) throw new Error(`unexpected page: ${text}`);
  } else {
    await page.goto(target, { timeout: 15_000 });
  }
  process.stdout.write(`opened ${target}\n`);
} finally {
  await browser.close();
}
