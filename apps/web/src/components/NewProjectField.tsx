import { useMemo, useState } from "react";
import { QueryError } from "@/components/Status";
import { Field, Select } from "@/components/ui/input";
import { useProjects } from "@/lib/queries";
import type { Scope } from "@/lib/scope";

/** The project the dialog last created in, for when it opens outside a project (All projects). */
const LAST_PROJECT_KEY = "andy.newTicket.project";

function lastProject(): string | null {
  try {
    return localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

export function saveLastProject(projectId: string) {
  try {
    localStorage.setItem(LAST_PROJECT_KEY, projectId);
  } catch {
    // Private mode: the next open starts from the first project instead.
  }
}

/**
 * The project a New form writes to: the scope's, else the last one used, else the first listed;
 * `field` is its picker, shown only with more than one project. `locked`: the project an earlier
 * step picked (AI-916: the description's), with no picker.
 */
export function useProjectChoice(scope: Scope, locked?: string) {
  const projects = useProjects();
  const ids = useMemo(() => (projects.data ?? []).map((p) => p.id), [projects.data]);
  const preferred = scope.kind === "project" ? scope.projectId : lastProject();
  const [chosen, setChosen] = useState<string | null>(null);
  const projectId = chosen ?? (preferred && ids.includes(preferred) ? preferred : (ids[0] ?? ""));
  if (locked) return { projectId: locked, field: null, error: null };
  const field =
    ids.length > 1 ? (
      <Field label="Project">
        <Select value={projectId} onChange={(e) => setChosen(e.target.value)}>
          {(projects.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.key}: {p.name}
            </option>
          ))}
        </Select>
      </Field>
    ) : null;
  const error = projects.error ? <QueryError error={projects.error} what="your projects" /> : null;
  return { projectId, field, error };
}
