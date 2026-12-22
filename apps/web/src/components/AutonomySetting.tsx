import type { MergeMode, Project } from "@andy/contracts";
import {
  AUTONOMY_ALWAYS_YOURS,
  AUTONOMY_LEVELS,
  AUTONOMY_SWITCHES,
  AUTONOMY_TEXT,
  autonomyLabel,
  autonomyOf,
  effectiveMergeMode,
  type AutonomySwitch,
} from "@andy/domain";
import { SaveError, SettingHeading } from "@/components/SettingRow";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { OptionCards } from "@/components/ui/option-cards";
import { useSetAutonomy } from "@/lib/project-settings-queries";
import { MERGE_MODE_OPTIONS, SETTING_LABELS } from "@/lib/settings-labels";

/** A switch's value by name: on/off, or the merge mode's name. */
function valueName(field: AutonomySwitch, value: boolean | MergeMode): string {
  if (field === "mergeMode") return MERGE_MODE_OPTIONS[value as MergeMode].label;
  return value ? "on" : "off";
}

/**
 * What Reset would change, one switch each: "Merge mode: Low risk → Merge when green", so a
 * Reset that loosens who merges says so before the click.
 */
function resetChanges(project: Project, state: ReturnType<typeof autonomyOf>): string {
  const want = AUTONOMY_SWITCHES[state.basedOn];
  return state.differs
    .map((field) => {
      const have = field === "mergeMode" ? effectiveMergeMode(project) : project[field];
      return `${SETTING_LABELS[field]}: ${valueName(field, have)} → ${valueName(field, want[field])}`;
    })
    .join("; ");
}

/**
 * Autonomy (AI-776, ADR-0277): how much of the project runs without Andy, as three option cards
 * at the top of Automation. Each card says what runs on its own and what is left for him. The
 * level is read from the project's switches, so a switch changed under Advanced shows "Custom,
 * based on <level>" with Reset, which puts every switch back to that level's values.
 */
export function AutonomySetting({ project }: { project: Project }) {
  const set = useSetAutonomy(project.id);
  const state = autonomyOf(project);
  const custom = state.level === "custom";
  return (
    <div className="space-y-2 border-b border-border py-2.5">
      <SettingHeading
        label="Autonomy"
        description={
          custom
            ? `${autonomyLabel(state)}. Reset changes ${resetChanges(project, state)}.`
            : "How much of this project runs without you. Picking a level sets every switch under Advanced in one change you can revert."
        }
        state={set}
        aside={
          custom && (
            <ActionButton
              mutation={set}
              variables={state.basedOn}
              pending="Resetting…"
              done={false}
              showError={false}
              size="sm"
              variant="outline"
            >
              Reset to {AUTONOMY_TEXT[state.basedOn].label}
            </ActionButton>
          )
        }
      />
      <OptionCards
        label="Autonomy"
        value={state.level === "custom" ? undefined : state.level}
        disabled={set.isPending}
        onValueChange={(level) => set.mutate(level)}
        className="sm:grid-cols-3"
        options={AUTONOMY_LEVELS.map((level) => {
          const t = AUTONOMY_TEXT[level];
          return {
            value: level,
            label: t.label,
            badge:
              custom && level === state.basedOn ? <Badge variant="attention">Custom</Badge> : null,
            description: (
              <span className="flex flex-col gap-2">
                <span>{t.runs}</span>
                <span className="border-t border-dashed border-border pt-1.5 text-foreground">
                  {t.yours}
                </span>
              </span>
            ),
          };
        })}
      />
      <p className="text-2xs text-muted-foreground">
        {AUTONOMY_ALWAYS_YOURS}
        {!project.buildEnabled &&
          " Builds are off, so nothing builds at any level. After you turn Builds on, pick the level again to start auto-build."}
      </p>
      <SaveError state={set} />
    </div>
  );
}
