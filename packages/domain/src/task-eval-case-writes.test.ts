import { InMemoryTaskEvalStore, type TaskEvalRun } from "@andy/contracts";
import { taskEvalRun } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { writeCase } from "./task-eval-case-writes";

/** AI-1154: one case's write, retried after another case's end wrote the run first. */
describe("writeCase", () => {
  const stamp = (run: TaskEvalRun) => new Date(Date.parse(run.updatedAt) + 1000).toISOString();

  it("GivenAnotherWriterFirst_WhenACaseIsWritten_ThenItRetriesAndKeepsTheOtherChange", async () => {
    const store = new InMemoryTaskEvalStore();
    const base = taskEvalRun();
    const two = { ...base, cases: [base.cases[0]!, { ...base.cases[0]!, caseId: "b" }] };
    const saved = await store.put(two, null);
    let first = true;
    const racing = {
      get: (id: string) => store.get(id),
      put: async (run: TaskEvalRun, ifUpdatedAt: string | null) => {
        if (first) {
          first = false;
          const other = structuredClone(saved);
          other.cases[1] = { ...other.cases[1]!, state: "passed" };
          await store.put({ ...other, updatedAt: stamp(saved) }, saved.updatedAt);
        }
        return store.put(run, ifUpdatedAt);
      },
    } as unknown as InMemoryTaskEvalStore;

    const after = await writeCase(racing, stamp, saved.id, 0, { state: "running", runId: null });

    expect(after.cases.map((c) => c.state)).toEqual(["running", "passed"]);
  });

  it("GivenNoRun_WhenACaseIsWritten_ThenItThrows", async () => {
    await expect(writeCase(new InMemoryTaskEvalStore(), stamp, "gone", 0, {})).rejects.toThrow(
      "the eval run is gone",
    );
  });
});
