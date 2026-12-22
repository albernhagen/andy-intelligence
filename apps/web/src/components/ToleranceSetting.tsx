import type { Project } from "@andy/contracts";
import { toleranceOf, toleranceText } from "@andy/domain";
import { PickerRow } from "@/components/SettingRow";
import { useUpdateProject } from "@/lib/project-settings-queries";
import {
  AUTO_BUILD_SIZE_OPTIONS,
  SETTING_LABELS,
  TOLERANCE_CONFIDENCE_OPTIONS,
  TOLERANCE_RISK_OPTIONS,
} from "@/lib/settings-labels";

/**
 * The Tolerance (AI-1015, ADR-0428), right under Autonomy: the largest start score at which work
 * runs without Andy. Its size part is the largest auto-build size (it replaced that setting's own
 * row), and decides what auto-build starts; with risk and confidence it decides which tickets'
 * recommended answers Autopilot takes. Scope, trust and spend questions always wait for Andy.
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
        Work at or under it runs without you: auto-build starts tickets up to this size, and while
        Autopilot is on it takes the recommended answer on these tickets&apos; questions, logged
        with Undo. A question whose wrong answer would change scope, trust or spend always waits for
        you, and so does a ticket refine hasn&apos;t scored.
      </p>
      <PickerRow
        label={SETTING_LABELS.autoBuildMaxSize}
        description="The largest ticket that builds, and has its questions answered, without you."
        value={project.autoBuildMaxSize ?? "any"}
        options={AUTO_BUILD_SIZE_OPTIONS}
        disabled={update.isPending}
        onValueChange={(size) => update.mutate({ autoBuildMaxSize: size === "any" ? null : size })}
        state={update}
      />
      <PickerRow
        label={SETTING_LABELS.toleranceRisk}
        description="The highest risk at which Autopilot answers a ticket's questions."
        value={project.toleranceRisk}
        options={TOLERANCE_RISK_OPTIONS}
        disabled={update.isPending}
        onValueChange={(toleranceRisk) => update.mutate({ toleranceRisk })}
        state={update}
      />
      <PickerRow
        label={SETTING_LABELS.toleranceConfidence}
        description="The lowest confidence at which Autopilot answers a ticket's questions."
        value={project.toleranceConfidence}
        options={TOLERANCE_CONFIDENCE_OPTIONS}
        disabled={update.isPending}
        onValueChange={(toleranceConfidence) => update.mutate({ toleranceConfidence })}
        state={update}
      />
    </section>
  );
}
