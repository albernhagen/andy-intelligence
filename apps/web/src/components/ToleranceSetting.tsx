import type { Project } from "@andy/contracts";
import { toleranceOf, toleranceText } from "@andy/domain";
import { PickerRow } from "@/components/SettingRow";
import { useUpdateProject } from "@/lib/project-settings-queries";
import { AUTO_BUILD_SIZE_OPTIONS, SETTING_LABELS } from "@/lib/settings-labels";

/**
 * The Tolerance (AI-1015, ADR-0428), right under Autonomy: the largest ticket size auto-build
 * starts without Andy (it replaced that setting's own row). Since AI-1364 it decides none of
 * Autopilot's answers (`answerHold`); since AI-1369 (ADR-0669) size is its only part.
 */
export function ToleranceSetting({ project }: { project: Project }) {
  const update = useUpdateProject(project.id);
  return (
    <section aria-label="Tolerance" className="space-y-2" data-testid="tolerance">
      <p className="text-sm">
        <span className="font-medium">Tolerance</span>{" "}
        <span className="text-muted-foreground">{toleranceText(toleranceOf(project))}</span>
      </p>
      <p className="text-xs text-muted-foreground">
        Auto-build starts tickets up to this size without you. While Autopilot is on it takes the
        recommended answer on any ticket&apos;s questions, whatever its size, risk or confidence,
        logged with Undo. A question about spend, access or security, merge rules or the goal, or
        one only you can answer, always waits for you.
      </p>
      <PickerRow
        label={SETTING_LABELS.autoBuildMaxSize}
        description="The largest ticket that builds without you."
        value={project.autoBuildMaxSize ?? "any"}
        options={AUTO_BUILD_SIZE_OPTIONS}
        disabled={update.isPending}
        onValueChange={(size) => update.mutate({ autoBuildMaxSize: size === "any" ? null : size })}
        state={update}
      />
    </section>
  );
}
