import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CatalogAlias, type CatalogModel, type ModelPrice } from "@andy/contracts";
import { aliasEvalView, aliasesOf, formatModelPrice, provisionalModels } from "@andy/domain";
import { useTaskEvals } from "@/components/evals/TaskEvals";
import { QueryError } from "@/components/Status";
import { ActionButton } from "@/components/ui/action-button";
import { unwrap, useApi } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { useLivePoll } from "@/lib/live";

/**
 * The model catalog (AI-477) on Settings → Default models, and its prices to confirm in the Inbox. Once a
 * week the model refresh moves each alias (opus, sonnet, haiku, fable) to its family's newest
 * version on its own; a new model's price is copied from the one it replaced until Andy confirms
 * it here. Routes naming a full model id stay pinned.
 */

export function useModelCatalog() {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["model-catalog"],
    queryFn: async () => unwrap(await api.GET("/api/models/catalog")),
  });
}

const ALIAS_LABEL: Record<CatalogAlias, string> = {
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

const FIELDS: { field: keyof ModelPrice; label: string }[] = [
  { field: "inputUsdPerMTok", label: "Input" },
  { field: "outputUsdPerMTok", label: "Output" },
  { field: "cacheReadUsdPerMTok", label: "Cache read" },
  { field: "cacheWriteUsdPerMTok", label: "Cache write" },
];

const input =
  "h-7 w-20 rounded-md border border-border bg-background px-2 text-sm tabular-nums disabled:opacity-50 max-sm:h-11 max-sm:text-base";
const button = "h-auto bg-background px-2 py-0.5 text-xs max-sm:min-h-11 max-sm:px-3";

/** A non-negative dollar amount with at most four decimals; else undefined. */
export function parsePrice(text: string): number | undefined {
  const m = /^\$?\s*(\d{1,5}(?:\.\d{1,4})?)$/.exec(text.trim());
  return m ? Number(m[1]) : undefined;
}

/** The catalog on Settings → Default models: each alias's model and price, and when it was last checked. */
export function ModelCatalogSection() {
  const catalog = useModelCatalog();
  if (catalog.error)
    return (
      <QueryError
        error={catalog.error}
        what="the model catalog"
        onRetry={() => void catalog.refetch()}
      />
    );
  if (!catalog.data) return null;
  const { catalog: c, updatedAt } = catalog.data;
  return (
    <section aria-label="Model versions" className="space-y-2">
      <h3 className="heading-section">Model versions</h3>
      <p className="text-xs text-muted-foreground">
        Each week the newest version of each model family is picked up on its own, so routes using
        opus, sonnet, haiku or fable follow it. A route naming a full model id stays on that
        version. Last checked: {c.checkedAt ? dateTime(c.checkedAt) : "not yet"}.
      </p>
      <ul className="divide-y divide-border rounded-md border border-border text-sm">
        {CatalogAlias.options.map((alias) => {
          const id = c.aliases[alias];
          const model = id ? c.models[id] : undefined;
          return (
            <li key={alias} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2">
              <span className="w-16 font-medium">{ALIAS_LABEL[alias]}</span>
              <span className="font-mono text-xs">{id ?? "none"}</span>
              {model && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {formatModelPrice(model.price)}
                </span>
              )}
              {model?.provisional && (
                <span className="rounded bg-attention/20 px-1.5 text-xs">price to confirm</span>
              )}
            </li>
          );
        })}
      </ul>
      {provisionalModels(c).map((m) => (
        <ConfirmPrice key={m.id} model={m} ifUpdatedAt={updatedAt} aliases={aliasesOf(c, m.id)} />
      ))}
    </section>
  );
}

/**
 * Inbox (AI-473: a reason and an action): each model whose price waits for Andy, with the form
 * to confirm it. Nothing when none waits.
 */
export function ModelPricesToConfirm() {
  const catalog = useModelCatalog();
  if (!catalog.data) return null;
  const { catalog: c, updatedAt } = catalog.data;
  const waiting = provisionalModels(c);
  if (waiting.length === 0) return null;
  return (
    <section aria-label="Model prices to confirm" className="space-y-2">
      <h3 className="px-2 heading-group">
        Model prices to confirm <span className="tabular-nums">{waiting.length}</span>
      </h3>
      {waiting.map((m) => (
        <ConfirmPrice key={m.id} model={m} ifUpdatedAt={updatedAt} aliases={aliasesOf(c, m.id)} />
      ))}
    </section>
  );
}

function ConfirmPrice(props: {
  model: CatalogModel;
  ifUpdatedAt: string | null;
  aliases: CatalogAlias[];
}) {
  const { model, ifUpdatedAt, aliases } = props;
  const api = useApi();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Partial<Record<keyof ModelPrice, string>>>({});
  const save = useMutation({
    mutationFn: async (price: ModelPrice) =>
      unwrap(
        await api.PUT("/api/models/catalog/{modelId}/price", {
          params: { path: { modelId: model.id } },
          body: { price, ifUpdatedAt },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["model-catalog"] }),
  });
  const text = (f: keyof ModelPrice) => draft[f] ?? String(model.price[f]);
  const parsed = Object.fromEntries(FIELDS.map(({ field }) => [field, parsePrice(text(field))]));
  const invalid = FIELDS.filter(({ field }) => parsed[field] === undefined);
  const named = aliases.map((a) => ALIAS_LABEL[a]).join(", ");
  return (
    <div
      role="group"
      aria-label={`Confirm the price of ${model.id}`}
      className="space-y-2 rounded-md border border-border bg-raised p-3"
    >
      <p className="text-sm">
        <span className="font-mono">{model.id}</span> is new
        {named ? ` and is what ${named} runs now` : ""}. Its price was copied from{" "}
        <span className="font-mono">{model.priceFrom ?? "the model it replaced"}</span>, because the
        provider's model list has no prices. Check Anthropic's pricing page, then confirm or correct
        it (USD per million tokens).
      </p>
      {model.eval && <AliasEval note={model.eval} />}
      <div className="flex flex-wrap gap-3">
        {FIELDS.map(({ field, label }) => (
          <label key={field} className="flex items-center gap-1 text-sm">
            {label} $
            <input
              aria-label={`${label} price for ${model.id}, USD per million tokens`}
              className={input}
              inputMode="decimal"
              value={text(field)}
              disabled={save.isPending}
              onChange={(e) => setDraft({ ...draft, [field]: e.target.value })}
            />
          </label>
        ))}
      </div>
      {invalid.length > 0 && (
        <p className="text-xs text-destructive">
          {invalid.map((f) => f.label).join(", ")}: dollars with at most four decimals.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <ActionButton
          mutation={save}
          variables={parsed as ModelPrice}
          pending="Confirming…"
          done={false}
          variant="outline"
          size="sm"
          className={button}
          disabled={invalid.length > 0}
        >
          Confirm price
        </ActionButton>
      </div>
    </div>
  );
}

/**
 * AI-703: the eval run the weekly refresh started when this version took an alias: its pass rate
 * and cost per passed case beside the last run from before the move, or why there is none.
 */
function AliasEval(props: { note: NonNullable<CatalogModel["eval"]> }) {
  const evals = useTaskEvals();
  const run = evals.data?.runs.find((r) => r.id === props.note.runId) ?? null;
  // A run the list can't be read for (loading, an error) shows nothing: "gone" is only for a list
  // that loaded without it.
  if (props.note.runId && !evals.data) return null;
  const view = aliasEvalView(props.note, run);
  if (!view) return null;
  return (
    <p className="text-sm text-muted-foreground">
      {view.line}{" "}
      <Link className="underline" to="/settings/models">
        Task evals
      </Link>
    </p>
  );
}
