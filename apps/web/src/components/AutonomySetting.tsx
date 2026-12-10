import type { Project } from "@andy/contracts";
import {
  AUTONOMY_ALWAYS_YOURS,
  AUTONOMY_LEVELS,
  AUTONOMY_TEXT,
  autonomyLabel,
  autonomyOf,
} from "@andy/domain";
import { SaveError, SettingHeading } from "@/components/SettingRow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { OptionCards } from "@/components/ui/option-cards";
import { useSetAutonomy } from "@/lib/queries";
import { SETTING_LABELS } from "@/lib/settings-labels";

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
  const changed = state.differs.map((f) => SETTING_LABELS[f]).join(", ");
  return (
    <div className="space-y-2 border-b border-border py-2.5">
      <SettingHeading
        label="Autonomy"
        description={
          custom
            ? `${autonomyLabel(state)}: changed under Advanced: ${changed}.`
            : "How much of this project runs without you. Picking a level sets every switch under Advanced in one change you can revert."
        }
        state={set}
        aside={
          custom && (
            <Button
              size="sm"
              variant="outline"
              disabled={set.isPending}
              onClick={() => set.mutate(state.basedOn)}
            >
              Reset to {AUTONOMY_TEXT[state.basedOn].label}
            </Button>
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
          " Builds are off, so nothing builds at any level until you turn Builds on."}
      </p>
      <SaveError state={set} />
    </div>
  );
}
