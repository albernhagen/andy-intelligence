/** The in-memory code host's workflow run logs (AI-647), with each read recorded. */
export class FakeWorkflowRunLogs {
  /** Log text by run id. */
  readonly logs = new Map<string, string>();
  /** The run ids read, in order. */
  readonly reads: string[] = [];

  async read(runId: string, maxChars: number): Promise<string | null> {
    this.reads.push(runId);
    return this.logs.get(runId)?.slice(-maxChars) ?? null;
  }
}
