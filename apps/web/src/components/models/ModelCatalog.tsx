import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CatalogAlias, type CatalogModel, type ModelPrice } from "@andy/contracts";
import { aliasEvalView, formatModelPrice } from "@andy/domain";
import { useTaskEvals } from "@/components/evals/TaskEvals";
import { QueryError } from "@/components/Status";
import { ActionButton } from "@/components/ui/action-button";
import { unwrap, useApi } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { useLivePoll } from "@/lib/live";

/**
 * The model catalog (AI-477) on Settings → Default models. Once a week the model refresh moves
 * each alias (opus, sonnet, haiku, fable) to its family's newest version on its own, in every
 * project, copying the replaced model's price with nothing to confirm (AI-1330). Andy can correct
 * a price here. Routes naming a full model id stay pinned.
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
        Each week the newest version of each model family is picked up on its own, so every
        project's routes using opus, sonnet, haiku or fable follow it. A new version keeps the price
        of the one it replaced until a release ships its list price; nothing waits for you. A route
        naming a full model id stays on that version. Last checked:{" "}
        {c.checkedAt ? dateTime(c.checkedAt) : "not yet"}.
      </p>
      <ul className="divide-y divide-border rounded-md border border-border text-sm">
        {CatalogAlias.options.map((alias) => {
          const id = c.aliases[alias];
          const model = id ? c.models[id] : undefined;
          return (
            <AliasRow key={alias} alias={alias} id={id} model={model} ifUpdatedAt={updatedAt} />
          );
        })}
      </ul>
    </section>
  );
}

function AliasRow(props: {
  alias: CatalogAlias;
  id: string | undefined;
  model: CatalogModel | undefined;
  ifUpdatedAt: string | null;
}) {
  const { alias, id, model, ifUpdatedAt } = props;
  const [editing, setEditing] = useState(false);
  return (
    <li className="space-y-2 px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="w-16 font-medium">{ALIAS_LABEL[alias]}</span>
        <span className="font-mono text-xs">{id ?? "none"}</span>
        {model && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatModelPrice(model.price)}
          </span>
        )}
        {model?.priceFrom && (
          <span className="text-xs text-muted-foreground">
            price copied from <span className="font-mono">{model.priceFrom}</span>
          </span>
        )}
        {model && !editing && (
          <button
            type="button"
            className="text-xs underline max-sm:min-h-11"
            onClick={() => setEditing(true)}
          >
            Correct price
          </button>
        )}
      </div>
      {model?.eval && <AliasEval note={model.eval} />}
      {model && editing && (
        <PriceForm model={model} ifUpdatedAt={ifUpdatedAt} onDone={() => setEditing(false)} />
      )}
    </li>
  );
}

/** Andy's correction of a model's price (USD per million tokens). */
function PriceForm(props: { model: CatalogModel; ifUpdatedAt: string | null; onDone: () => void }) {
  const { model, ifUpdatedAt, onDone } = props;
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
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["model-catalog"] });
      onDone();
    },
  });
  const text = (f: keyof ModelPrice) => draft[f] ?? String(model.price[f]);
  const parsed = Object.fromEntries(FIELDS.map(({ field }) => [field, parsePrice(text(field))]));
  const invalid = FIELDS.filter(({ field }) => parsed[field] === undefined);
  return (
    <div
      role="group"
      aria-label={`Correct the price of ${model.id}`}
      className="space-y-2 rounded-md border border-border bg-raised p-3"
    >
      <p className="text-sm">
        The price of <span className="font-mono">{model.id}</span> in USD per million tokens, as
        Anthropic's pricing page lists it. Chat spend checks and run costs use it within a minute.
      </p>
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
          pending="Saving…"
          done={false}
          variant="outline"
          size="sm"
          className={button}
          disabled={invalid.length > 0}
        >
          Save price
        </ActionButton>
        <button type="button" className="text-xs underline max-sm:min-h-11" onClick={onDone}>
          Cancel
        </button>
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
