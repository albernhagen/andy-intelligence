#!/usr/bin/env node
// One shard's test list for the UI check's parallel jobs (AI-509). Playwright's own `--shard`
// cuts the suite into contiguous runs, so the slow checks that sit together in one file (the
// silent-buttons sweep) all land in the last shard. This deals the tests out in turn instead:
// test i goes to shard (i mod total) + 1, so every shard gets its share of each file.
//
// Usage: node scripts/e2e-shard.mjs <index> <total> <list.json> <out.txt>
//   list.json: `playwright test --list --reporter=json` (file paths relative to its rootDir)
//   out.txt:   the shard's tests, one per line, for `playwright test --test-list out.txt`
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SEP = " › "; // `›`, the separator Playwright's test list reads

/** Every test in the listing, in order, as `file › title › title`. */
export function testsOf(listing) {
  const out = [];
  const walk = (suite, file, titles) => {
    for (const spec of suite.specs ?? []) {
      const path = [...titles, spec.title];
      if (path.some((t) => t.includes("›"))) {
        throw new Error(
          `a test title holds "›", which a test list can't name: ${path.join(" / ")}`,
        );
      }
      out.push([file, ...path].join(SEP));
    }
    for (const child of suite.suites ?? []) walk(child, file, [...titles, child.title]);
  };
  for (const fileSuite of listing.suites ?? []) walk(fileSuite, fileSuite.file, []);
  return out;
}

/** Shard `index` (1-based) of `total`: every total-th test, starting at index - 1. */
export function shardOf(tests, index, total) {
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    total < 1 ||
    index < 1 ||
    index > total
  ) {
    throw new Error(`bad shard ${index}/${total}`);
  }
  return tests.filter((_, i) => i % total === index - 1);
}

function main([index, total, listPath, outPath]) {
  if (!index || !total || !listPath || !outPath) {
    process.stderr.write("usage: e2e-shard.mjs <index> <total> <list.json> <out.txt>\n");
    process.exitCode = 2;
    return;
  }
  const tests = testsOf(JSON.parse(readFileSync(listPath, "utf8")));
  const mine = shardOf(tests, Number(index), Number(total));
  if (mine.length === 0) throw new Error(`shard ${index}/${total} got no tests of ${tests.length}`);
  writeFileSync(outPath, `${mine.join("\n")}\n`);
  process.stdout.write(`Shard ${index}/${total}: ${mine.length} of ${tests.length} tests.\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
