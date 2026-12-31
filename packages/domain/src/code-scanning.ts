import type {
  AlertSeverity,
  AlertThresholds,
  CodeHost,
  HeadCheck,
  NewAlerts,
  RequiredCheck,
  ScanRefusal,
} from "@andy/contracts";
import type { FailedCheck } from "./review-comments";

/**
 * AI-1124: the branch rules' code scanning tools (`RequiredCheck.codeScanning`) block a merge on
 * their results, which reach the head as a check run named after the tool. One counts like any
 * required check, but only once a run of its name is on the head: running holds the PR, failed
 * fails it, passed passes it. With no run it holds nothing, so a repo that has the rule but never
 * uploads that tool's results isn't stalled, and is never named missing.
 *
 * AI-1484 (ADR-0730): GitHub passes that run even when it reports new alerts the rule blocks on
 * (a medium alert under a `medium_or_higher` rule), and then refuses the merge. Such a run is
 * read as failed here, once for every reader: the gate, the fix tasks, the merge card. So is
 * the run of a tool whose alerts the host refused this head for, until the run says otherwise.
 * Two readers don't pass the refusal: a fresh build's prompt (its new PR is judged on its own
 * head), and PRs no ticket owns, which have no build run to record one on.
 */

/** A head and the refusal recorded on its build run, if any (`PrFixState.scanRefusal`). */
export interface HeadRefusal {
  headSha?: string | undefined;
  refusal?: ScanRefusal | null | undefined;
}

const SECURITY: Record<AlertThresholds["security"], readonly AlertSeverity[]> = {
  none: [],
  critical: ["critical"],
  high_or_higher: ["critical", "high"],
  medium_or_higher: ["critical", "high", "medium"],
  all: ["critical", "high", "medium", "low"],
};
const OTHER: Record<AlertThresholds["other"], readonly AlertSeverity[]> = {
  none: [],
  errors: ["error"],
  errors_and_warnings: ["error", "warning"],
  all: ["error", "warning", "note"],
};

/**
 * Whether the rule blocks on these alerts. When the host names too little to tell, false: the
 * merge is tried, and a refusal is then recorded and fixed (`scan-refusals.ts`).
 */
export function alertsBlock(rule: AlertThresholds | undefined, alerts: NewAlerts | undefined) {
  if (!rule || !alerts) return false;
  const blocking = [...SECURITY[rule.security], ...OTHER[rule.other]];
  if (alerts.severities.length === 0) return rule.other === "all";
  return alerts.severities.some((s) => blocking.includes(s));
}

/** What the tool's runs on a head say, to notice when that changes (alerts dismissed, a new scan). */
export function scanReading(tool: string, checks: readonly HeadCheck[]): string {
  return checks
    .filter((c) => c.name === tool)
    .map((c) => JSON.stringify([c.id, c.status, c.conclusion, c.completedAt, c.newAlerts]))
    .sort()
    .join("\n")
    .slice(0, 1000);
}

/**
 * The required checks that count on a head and its check runs as they count: a code scanning tool
 * only once its run is there, and its passed run as failed when its alerts block the merge.
 */
export function judgedScans(
  required: readonly RequiredCheck[],
  checks: readonly HeadCheck[],
  { headSha, refusal }: HeadRefusal = {},
): { required: RequiredCheck[]; checks: HeadCheck[] } {
  const refused =
    refusal && refusal.headSha === headSha && refusal.reading === scanReading(refusal.tool, checks)
      ? refusal.tool
      : null;
  const judged = required.filter((r) => !r.codeScanning || checks.some((c) => c.name === r.name));
  const items = checks.map((c): HeadCheck => {
    const rules = judged.filter((r) => r.codeScanning && r.name === c.name);
    const blocks = c.name === refused || rules.some((r) => alertsBlock(r.blocksOn, c.newAlerts));
    const passed = ["success", "neutral", "skipped"].includes(c.conclusion ?? "");
    return blocks && passed ? { ...c, conclusion: "failure" } : c;
  });
  if (refused !== null) {
    // The host named a tool the rules or the head's runs don't show: it still blocks the merge.
    if (!judged.some((r) => r.name === refused)) {
      judged.push({ name: refused, sourceId: null, codeScanning: true });
    }
    if (!items.some((c) => c.name === refused)) {
      items.push({ name: refused, status: "completed", conclusion: "failure", sourceId: null });
    }
  }
  return { required: judged, checks: items };
}

/**
 * A code scanning run's alerts, one `path:line: message` line each, whole lines up to `maxChars`;
 * null when it left none. Untrusted text: the tool read the PR's code.
 */
async function alertLines(
  host: Pick<CodeHost, "checkAnnotations">,
  repo: string,
  checkId: number,
  maxChars: number,
): Promise<string | null> {
  const notes = (await host.checkAnnotations(repo, checkId)) ?? [];
  let text = "";
  for (const n of notes) {
    const at = [n.path ?? "unknown file", ...(n.line ? [n.line] : [])].join(":");
    const what = [n.title, n.message].filter(Boolean).join(": ").replace(/\s+/g, " ");
    const line = `${at}: ${what}\n`;
    if (text.length + line.length > maxChars) break;
    text += line;
  }
  return text.trim() || null;
}

export interface FailedCheckRead {
  repo: string;
  required: readonly RequiredCheck[];
  maxChars: number;
}

/**
 * What an agent is told of a failed check: a code scanning tool's alerts, else the end of its log;
 * a null log when neither can be read.
 */
export async function failedCheckOf(
  host: Pick<CodeHost, "checkLog" | "checkAnnotations">,
  check: HeadCheck,
  { repo, required, maxChars }: FailedCheckRead,
): Promise<FailedCheck> {
  const { name, id } = check;
  if (id == null) return { name, log: null };
  const read = (what: Promise<string | null>) =>
    what.catch((err: unknown) => {
      const fields = { component: "code-scanning", check: name, error: String(err) };
      console.log(
        JSON.stringify({ severity: "WARNING", message: "check log not read", ...fields }),
      );
      return null;
    });
  const scan = required.some((r) => r.codeScanning && r.name === name) || !!check.newAlerts;
  const alerts = scan ? await read(alertLines(host, repo, id, maxChars)) : null;
  if (alerts !== null) return { name, log: alerts, alerts: true };
  return { name, log: await read(host.checkLog(repo, id, maxChars)) };
}
