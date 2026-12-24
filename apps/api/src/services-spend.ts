import {
  GlobalSpendCaps,
  ModelCatalogService,
  SpendAlerts,
  SpendGate,
  NO_PRICES,
  withClaudeApiPrices,
} from "@andy/domain";
import { ChatService } from "./chat-service";
import type { wrapStores, sharedDeps } from "./services-stores";

/** The wrapped stores and the shared values every later phase of `createServices` reads. */
export type BaseContext = ReturnType<typeof wrapStores> & ReturnType<typeof sharedDeps>;

/** Spend caps, the model catalog, the spend gate and chat turns on the Claude API. */
export function spendServices({ deps, now, configChanges, appUrl, routingStore }: BaseContext) {
  // AI-276: the global spend caps, read by project cap checks, the spend gate and the settings.
  const globalSpendCaps = new GlobalSpendCaps(deps.spendCapsStore ?? null, configChanges, now);
  // AI-477: the model catalog, read by chat, the spend gate and run costs; the weekly refresh
  // moves its aliases.
  const modelCatalog = new ModelCatalogService(deps.modelCatalogStore ?? null, configChanges, now);
  const catalogNow = () => modelCatalog.catalog();
  // AI-257: spend notices (80% of a cap, a stop) go to the Needs-you email when it is on, else
  // to the logs; their dedupe and daily cap live in the stored notice ledger.
  const spendAlerts = deps.spendNotices
    ? new SpendAlerts({
        tracker: deps.tracker,
        ledger: deps.spendNotices,
        notifier: deps.email?.notifier ?? null,
        appUrl,
        now,
      })
    : null;
  // AI-248: prices only for the Claude API chat models (AI-423), so the gate refuses every other
  // pay_per_use start. Caps: the defaults, narrowed by the project's own (AI-249).
  const spendPrices = withClaudeApiPrices(NO_PRICES, catalogNow);
  const spendGate = deps.spendLedger
    ? new SpendGate(
        deps.spendLedger,
        spendPrices,
        async (id) => ({
          // Unreadable global caps throw here, and the gate starts no paid task (fail closed).
          global: await globalSpendCaps.caps(),
          project: (await deps.tracker.getProject(id))?.spendCaps ?? null,
        }),
        now,
        spendAlerts ? (event) => spendAlerts.handle(event) : null,
      )
    : null;
  // AI-423: chat turns on the Claude API, off until the provider is on and the key exists.
  const chat =
    spendGate && deps.chatModel
      ? new ChatService(
          deps.runs,
          deps.chatModel,
          spendGate,
          spendPrices,
          routingStore,
          now,
          catalogNow,
        )
      : null;
  return { globalSpendCaps, modelCatalog, catalogNow, spendGate, chat };
}
