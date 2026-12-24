import { CodeHostEvent } from "../entities";
import {
  EvalCapError,
  type CodeEventLog,
  type EvalCaseResult,
  type EvalRunOptions,
  type EvalSuiteRun,
  type Evaluator,
  type RecordResult,
} from "../ports";

/**
 * In-memory CodeEventLog. The check and the write have no await between them: atomic.
 * @public Used by @andy/api, @andy/web through `exports.gen.ts`, which knip doesn't follow.
 */
export class InMemoryCodeEventLog implements CodeEventLog {
  private readonly events = new Map<string, CodeHostEvent>();

  async record(event: CodeHostEvent): Promise<RecordResult> {
    const parsed = CodeHostEvent.parse(event);
    if (this.events.has(parsed.deliveryId)) return "duplicate";
    this.events.set(parsed.deliveryId, parsed);
    return "recorded";
  }

  async get(deliveryId: string): Promise<CodeHostEvent | null> {
    const event = this.events.get(deliveryId);
    return event ? structuredClone(event) : null;
  }
}

/**
 * Fake evaluator: each case returns its scripted outcome; an unscripted case is an error.
 * @public Used by the contracts tests through `exports.gen.ts`, which knip doesn't follow.
 */
export class InMemoryEvaluator implements Evaluator {
  readonly runs: { suite: string; caseIds: string[] }[] = [];

  constructor(private readonly scripted: Record<string, Omit<EvalCaseResult, "caseId">> = {}) {}

  async score(): Promise<{ score: number }> {
    return { score: 0 };
  }

  async runSuite(suite: string, options: EvalRunOptions): Promise<EvalSuiteRun> {
    if (options.caseIds.length > options.maxCases) {
      throw new EvalCapError(`${options.caseIds.length} cases over the cap of ${options.maxCases}`);
    }
    this.runs.push({ suite, caseIds: [...options.caseIds] });
    return {
      suite,
      cases: options.caseIds.map((caseId) => {
        const s = this.scripted[caseId];
        return s
          ? { caseId, ...structuredClone(s) }
          : {
              caseId,
              status: "error",
              passed: false,
              inputTokens: null,
              failures: ["unknown case"],
            };
      }),
    };
  }
}
