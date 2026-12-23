import type { ChangeRecord, ChangeSignal, ChangeVerdict } from "@andy/contracts";
import { useQuery } from "@tanstack/react-query";
import { unwrap, useApi } from "@/lib/api";

/**
 * Did a merged improvement help (AI-941)? Each change record's signal, its numbers in the 14
 * days before the merge and, once measured, after it, with the verdict. Plain text only.
 */

/** A project's change records (AI-941): did each merged improvement help? Latest 20. */
function useChangeRecords(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["change-records", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/change-records", {
          params: { path: { projectId } },
        }),
      ),
  });
}

/** One change record (AI-941), e.g. a platform fix ticket's `fix-<ticketId>`; null when none. */
function useChangeRecord(projectId: string, recordId: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["change-records", projectId, recordId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/change-records/{recordId}", {
          params: { path: { projectId, recordId } },
        }),
      ).record,
  });
}

const VERDICT_TEXT: Record<ChangeVerdict, string> = {
  helped: "Helped",
  no_effect: "No effect",
  worse: "Worse",
  not_enough_data: "Not enough data",
};

function signalText(signal: ChangeSignal): string {
  switch (signal.kind) {
    case "finding_kind":
      return `PRs with review findings of kind ${signal.findingKind}`;
    case "task_cause":
      return `${signal.step} tasks that ${signal.cause.replaceAll("-", " ")}`;
    case "failure_signature":
      return `agent tasks that failed with ${signal.signature}`;
  }
}

const day = (iso: string) => iso.slice(0, 10);

/** One line: what was measured, before and after, and the verdict or when it is due. */
export function changeRecordText(record: ChangeRecord): string {
  const { before, after } = record;
  const what = signalText(record.signal);
  const was = `${before.count} of ${before.total} in the 14 days before the merge`;
  if (record.verdict && after) {
    return `${VERDICT_TEXT[record.verdict]}: ${what}, ${was}; ${after.count} of ${after.total} after.`;
  }
  const due = record.dueAt ? `; measured again on ${day(record.dueAt)}` : "";
  const extended = record.extended ? " (window extended once: too little data)" : "";
  return `Measuring: ${what}, ${was}${due}${extended}.`;
}

/** A project's change records, under its config proposals; nothing when there are none. */
export function MeasuredChanges({ projectId }: { projectId: string }) {
  const records = useChangeRecords(projectId).data ?? [];
  if (records.length === 0) return null;
  return (
    <section aria-label="Measured changes" className="space-y-1 pt-2">
      <h4 className="heading-group">Measured changes</h4>
      <ul className="space-y-1 text-sm">
        {records.map((r) => (
          <li key={r.id}>
            <span className="text-muted-foreground">PR #{r.pullRequest.number}: </span>
            {changeRecordText(r)}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** One source's change record (a platform fix ticket's); nothing until its PR merged. */
export function ChangeRecordLine({ projectId, recordId }: { projectId: string; recordId: string }) {
  const record = useChangeRecord(projectId, recordId).data;
  if (!record) return null;
  return (
    <p role="status" className="text-sm">
      {changeRecordText(record)}
    </p>
  );
}
