import { StepMode, UiStep, type RoutingConfig } from "@andy/contracts";
import { Segmented } from "@/components/ui/segmented";
import { STEP_MODE_LABELS, UI_STEP_LABELS } from "@/lib/settings-labels";

type Modes = RoutingConfig["modes"];

const MODE_OPTIONS = StepMode.options.map((m) => ({ value: m, label: STEP_MODE_LABELS[m].name }));

/**
 * Inline or agent for each step Andy drives from the web app (AI-531, ADR-0207): inline is one
 * direct Claude call (the Claude API provider must be on), agent is the step's agent task. Build,
 * fix, review, verify, update from main and auto-refine always run as agents, so they aren't here. A changed
 * or just-saved step says so, as the tier rows do.
 */
export function StepModes({
  modes,
  edited,
  saved,
  onChange,
}: {
  modes: Modes;
  edited: (step: UiStep) => boolean;
  saved: (step: UiStep) => boolean;
  onChange: (modes: Modes) => void;
}) {
  return (
    <section aria-labelledby="step-modes" className="flex flex-col gap-2">
      <div>
        <h2 id="step-modes" className="font-medium">
          Inline or agent
        </h2>
        <p className="text-xs text-muted-foreground">
          Steps you start in the web app. Inline is a single Claude call that answers in seconds
          (needs the Claude API or the subscription&apos;s chat switch on); agent runs the
          step&apos;s agent task, which can read the repo and takes minutes. Build, fix, review,
          post-deploy check, update from main and auto-refine always run as agents.
        </p>
      </div>
      <ul className="divide-y divide-border rounded-lg border border-border bg-raised">
        {UiStep.options.map((step) => (
          <li
            key={step}
            aria-label={`${UI_STEP_LABELS[step].name}: inline or agent`}
            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
          >
            <div className="flex min-w-0 flex-1 basis-40 flex-col">
              <span className="flex items-center gap-2 font-medium">
                {UI_STEP_LABELS[step].name}
                {edited(step) ? (
                  <span className="text-xs font-normal text-attention">Edited</span>
                ) : saved(step) ? (
                  <span role="status" className="text-xs font-normal text-muted-foreground">
                    Saved
                  </span>
                ) : null}
              </span>
              <span className="text-xs text-muted-foreground">
                {UI_STEP_LABELS[step].description}
              </span>
            </div>
            <Segmented
              label={`${UI_STEP_LABELS[step].name} runs`}
              value={modes[step]}
              options={MODE_OPTIONS}
              onChange={(m) => onChange({ ...modes, [step]: m })}
              className="gap-0.5 rounded-md bg-muted p-0.5"
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
