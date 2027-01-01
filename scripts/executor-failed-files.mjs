// AI-1529: the test files a check's output marks as failed, for `executor-sandbox.mjs`, which runs
// on the runner outside the sandbox. `changed-checks.mjs` is copied alone into the sandbox and its
// changes get no access review, so neither file imports the other: each has this same block.

/** ANSI colour codes, which tools add to their output. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

// ---- failed test files (kept alike in executor-failed-files.mjs and changed-checks.mjs) ----
/** The line of changed-checks' summary that names the failing test files (AI-1529). */
export const FAILED_FILES_LINE = "=== failed test files: ";
/** Failing test files named at most, for the same line. */
const FAILED_FILES_MAX = 20;
/** A line a test runner marks as failed, after pnpm's `<package> <script>: ` prefix if any. */
const FAILED_LINE = /^(?:\S+ \S+: )?\s*(?:FAIL|FAILED|❯|×|✗|✘|✖)\s/;
/** A failed Go test's own line (`    plan_test.go:12: ...`) and a failed Terraform test file's. */
const FAILED_PLACE = /^\s*(\S+_test\.go):\d+:|^\s*(\S+\.tftest\.hcl)\.\.\. fail/;
const TEST_PATH =
  /(?:^|[\s(|])((?:[\w@.+-]*\/)*(?:[\w@+.-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w.-]+_test\.(?:go|py)|[\w.-]+\.tftest\.hcl|test_[\w.-]+\.py))(?=$|[\s:,)>])/g;

/**
 * AI-1529: the test files a check's output marks as failed, each once. The middle of a long output
 * is cut before the control plane reads it, so the summary names them (`FAILED_FILES_LINE`).
 */
export function failedTestFiles(output) {
  const found = new Set();
  for (const line of String(output ?? "")
    .replace(ANSI, "")
    .split("\n")) {
    const place = FAILED_PLACE.exec(line);
    if (place) found.add(place[1] ?? place[2]);
    else if (FAILED_LINE.test(line)) for (const m of line.matchAll(TEST_PATH)) found.add(m[1]);
  }
  return [...found].map((f) => f.replace(/^\.\//, "")).slice(0, FAILED_FILES_MAX);
}

// ---- end of failed test files ----
