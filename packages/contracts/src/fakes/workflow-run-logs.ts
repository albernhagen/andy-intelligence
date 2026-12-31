/** The in-memory code host's workflow run logs (AI-647), with each read recorded. */
export class FakeWorkflowRunLogs {
  /** Log text by run id; one job's by `<run id>/<job>`. */
  readonly logs = new Map<string, string>();
  /** The run ids read, in order. */
  readonly reads: string[] = [];

  async read(runId: string, maxChars: number, job?: string): Promise<string | null> {
    const key = job === undefined ? runId : `${runId}/${job}`;
    this.reads.push(key);
    return this.logs.get(key)?.slice(-maxChars) ?? null;
  }
}
