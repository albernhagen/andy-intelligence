import { useState } from "react";
import { ProviderKey, type ProviderRouting } from "@andy/contracts";
import { QUOTA_WINDOWS } from "@andy/domain";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { PROVIDER_LABELS } from "@/lib/settings-labels";

const control = "h-11 w-20 text-base tabular-nums sm:h-8 sm:text-sm";

type Providers = Record<ProviderKey, ProviderRouting>;

/** A percentage being typed may be NaN until it is a whole number. */
const pct = (n: number) => (Number.isNaN(n) ? "?" : `${n}`);

/** Whether a provider has quota windows, so its warn, pause and reserve levels mean something. */
const hasQuota = (key: ProviderKey) => QUOTA_WINDOWS[key].length > 0;

/**
 * A provider's state in one line: "Warn at 70%, pause at 80%, keep 20% in reserve", "Paid per
 * use, held by spend caps" or "Off".
 */
export function providerSummary(key: ProviderKey, p: ProviderRouting): string {
  const paid = PROVIDER_LABELS[key].paid;
  if (!p.enabled) return paid ? "Off · paid per use" : "Off";
  if (!hasQuota(key)) return "Paid per use, held by spend caps";
  const levels = `Warn at ${pct(p.warnPct)}%, pause at ${pct(p.pausePct)}%`;
  const reserve = p.reservePct !== 0 ? `, keep ${pct(p.reservePct)}% in reserve` : "";
  return `${levels}${reserve}${paid ? " · paid, counts against spend caps" : ""}`;
}

/**
 * Each provider as a row (AI-376: Models): a switch with its plain name, its levels in a line,
 * and, for a provider with quota windows (the Claude subscription), Edit to change the reserve,
 * warn and pause percentages. The Claude API is held by spend caps, not levels, so it has no Edit.
 * Every change waits in the save bar. A provider in `alwaysOn` (project AI's Claude API, AI-435)
 * shows on and its switch is locked.
 */
export function ProviderSettings({
  providers,
  alwaysOn = [],
  edited,
  saved,
  onChange,
}: {
  providers: Providers;
  alwaysOn?: readonly ProviderKey[];
  edited: (key: ProviderKey) => boolean;
  saved: (key: ProviderKey) => boolean;
  onChange: (providers: Providers) => void;
}) {
  const [open, setOpen] = useState<ProviderKey | null>(null);
  const set = (key: ProviderKey, patch: Partial<ProviderRouting>) =>
    onChange({ ...providers, [key]: { ...providers[key], ...patch } });
  return (
    <section aria-label="Providers" className="flex flex-col gap-2">
      <h2 className="heading-section">Providers</h2>
      <ul className="divide-y divide-border rounded-lg border border-border bg-raised">
        {ProviderKey.options.map((key) => {
          const locked = alwaysOn.includes(key);
          const p = locked ? { ...providers[key], enabled: true } : providers[key];
          const name = PROVIDER_LABELS[key].name;
          return (
            <li key={key} aria-label={name} className="flex flex-col gap-2 px-3 py-2">
              <div className="flex items-start justify-between gap-2">
                <Switch
                  aria-label={`${name} on`}
                  checked={p.enabled}
                  disabled={locked}
                  onCheckedChange={(enabled) => set(key, { enabled })}
                  label={
                    <span className="flex items-center gap-2">
                      {name}
                      {edited(key) ? (
                        <span className="text-xs font-normal text-attention">Edited</span>
                      ) : saved(key) ? (
                        <span role="status" className="text-xs font-normal text-muted-foreground">
                          Saved
                        </span>
                      ) : null}
                    </span>
                  }
                  description={
                    locked
                      ? `Always on for this project. ${providerSummary(key, p)}`
                      : providerSummary(key, p)
                  }
                />
                {hasQuota(key) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-11 shrink-0 px-2 text-muted-foreground sm:h-7"
                    aria-expanded={open === key}
                    aria-label={`Edit ${name} levels`}
                    onClick={() => setOpen(open === key ? null : key)}
                  >
                    {open === key ? "Close" : "Edit"}
                  </Button>
                )}
              </div>
              {open === key && hasQuota(key) && (
                <div className="flex flex-wrap gap-x-4 gap-y-2 pl-9">
                  <PercentField
                    label={`${name} reserve`}
                    text="Keep in reserve"
                    value={p.reservePct}
                    onChange={(v) => set(key, { reservePct: v })}
                  />
                  <PercentField
                    label={`${name} warn`}
                    text="Warn at"
                    value={p.warnPct}
                    onChange={(v) => set(key, { warnPct: v })}
                  />
                  <PercentField
                    label={`${name} pause`}
                    text="Pause at"
                    value={p.pausePct}
                    onChange={(v) => set(key, { pausePct: v })}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * A 0–100 field that keeps what is typed. A whole number in range is passed on; anything else
 * (cleared, out of range) is passed on as NaN, so the editor blocks the save and names the
 * field instead of saving the old value or a 0.
 */
function PercentField({
  label,
  text,
  value,
  onChange,
}: {
  label: string;
  text: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const [typed, setTyped] = useState(Number.isNaN(value) ? "" : String(value));
  const parsed = Number(typed);
  const valid = typed.trim() !== "" && Number.isInteger(parsed) && parsed >= 0 && parsed <= 100;
  return (
    <label className="flex items-center gap-1 text-xs text-muted-foreground">
      {text}
      <Input
        type="number"
        min={0}
        max={100}
        aria-label={label}
        aria-invalid={!valid}
        className={`${control} ${valid ? "" : "border-destructive"}`}
        value={typed}
        onChange={(e) => {
          setTyped(e.target.value);
          const n = Number(e.target.value);
          const ok = e.target.value.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= 100;
          onChange(ok ? n : Number.NaN);
        }}
      />
      %
    </label>
  );
}
