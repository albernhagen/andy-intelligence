#!/usr/bin/env node
// Runs inside the sandbox, from probe.sh (AI-1469): opens one page in the Chromium the executor
// installed, with the repo's own Playwright.
//   browser-probe.mjs localhost   serves a page on 127.0.0.1, reads its text, saves a screenshot
//   browser-probe.mjs <url>       opens an outside page: the sandbox must refuse it
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const TEXT = "sandbox lab";

/** Opens the target in a new browser; throws unless the page loads (and, on localhost, renders). */
export async function openPage(target, chromium) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    if (target === "localhost") await openLocalPage(page);
    else await page.goto(target, { timeout: 15_000 });
  } finally {
    await browser.close();
  }
}

async function openLocalPage(page) {
  const server = createServer((_, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<h1>${TEXT}</h1>`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const text = await page.locator("h1").innerText();
    const shot = await page.screenshot({ path: ".sandbox-lab-out/browser.png" });
    if (text !== TEXT || shot.length < 1000) throw new Error(`unexpected page: ${text}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  const { chromium } = createRequire(`${process.cwd()}/apps/web/package.json`)("@playwright/test");
  await openPage(target, chromium);
  process.stdout.write(`opened ${target}\n`);
}
