import {
  Firestore,
  type CollectionReference,
  type DocumentData,
  type FirestoreDataConverter,
  type QueryDocumentSnapshot,
} from "@google-cloud/firestore";
import {
  CodeHostEvent,
  ConfigChange,
  ProposalLookupCursor,
  ReviewVerdict,
  Model,
  OAuthGrant,
  Policy,
  Project,
  ProjectLogo,
  Provider,
  PushSendState,
  PushSettings,
  PushSubscription,
  QuotaClear,
  QuotaReading,
  Question,
  DigestSummary,
  Stall,
  EpicBreakdown,
  ItemChatRecord,
  Milestone,
  SystemReviewRun,
  TaskEvalRun,
  SystemReviewSummary,
  ChangeRecord,
  ImproveRun,
  Release,
  ReleaseNote,
  Run,
  Ticket,
  TicketEvent,
  Tier,
} from "@andy/contracts";
import type { z } from "zod";
import {
  ticketEventV2toV3,
  ticketV1toV2,
  ticketV2toV3,
  ticketV3toV4,
  upgrade,
  type Upgrader,
} from "./upgrade";
import { LIVE_SIGNAL_READERS_PATH, LIVE_SIGNALS_PATH } from "./live-signals";

/**
 * Firestore persistence (ADR-0017), the shared pieces every store module uses. This module
 * imports nothing else from the package except `./upgrade` and `./live-signals`, so store
 * modules import from here, never from `./index`, and the barrel has no import cycle (AI-1097).
 * Documents are validated with the same Zod schemas
 * as the API, so contracts stay the single schema definition; there are no migrations.
 * Each document carries `_v` (schema version) so readers can upgrade old shapes lazily.
 */

/**
 * v2: ticket model v2 (ADR-0058), upgraded on read by `ticketV1toV2`. v3: no Monitoring stage
 * (ADR-0069): tickets and their `stage_changed` events read it as Done (`ticketV2toV3`,
 * `ticketEventV2toV3`). v4: no removed agent tools or providers in ticket overrides (ADR-0273,
 * `ticketV3toV4`). Other collections have nothing to upgrade.
 */
export const SCHEMA_VERSION = 4;

/** Collection layout. Tickets and their history live under their project. */
export const collections = {
  projects: { path: () => "projects", schema: Project },
  tickets: {
    path: (projectId: string) => `projects/${projectId}/tickets`,
    schema: Ticket,
    upgraders: { 1: ticketV1toV2, 2: ticketV2toV3, 3: ticketV3toV4 },
  },
  ticketEvents: {
    path: (projectId: string, ticketId: string) =>
      `projects/${projectId}/tickets/${ticketId}/events`,
    schema: TicketEvent,
    // Events never changed shape before v3, so a v1 event upgrades straight through.
    upgraders: {
      1: (data: DocumentData) => data,
      2: ticketEventV2toV3,
      3: (data: DocumentData) => data,
    },
  },
  questions: { path: () => "questions", schema: Question },
  runs: { path: () => "runs", schema: Run },
  providers: { path: () => "providers", schema: Provider },
  models: { path: () => "models", schema: Model },
  tiers: { path: () => "tiers", schema: Tier },
  policies: { path: () => "policies", schema: Policy },
  quotaReadings: { path: () => "quotaReadings", schema: QuotaReading },
  quotaClears: { path: () => "quotaClears", schema: QuotaClear },
  configChanges: { path: () => "configChanges", schema: ConfigChange },
  proposalLookupCursors: { path: () => "proposalLookupCursors", schema: ProposalLookupCursor },
  reviewVerdicts: { path: () => "reviewVerdicts", schema: ReviewVerdict },
  releases: { path: () => "releases", schema: Release },
  releaseNotes: {
    path: (projectId: string) => `projects/${projectId}/releaseNotes`,
    schema: ReleaseNote,
  },
  milestones: {
    path: (projectId: string) => `projects/${projectId}/milestones`,
    schema: Milestone,
  },
  /** AI-383: one breakdown per top-level epic, keyed by the epic's id (ADR-0155). */
  epicBreakdowns: {
    path: (projectId: string) => `projects/${projectId}/epicBreakdowns`,
    schema: EpicBreakdown,
  },
  /** AI-645: Chat with Andy Intelligence, one conversation per anchor (ADR-0234). Server-only. */
  chats: {
    path: (projectId: string) => `projects/${projectId}/chats`,
    schema: ItemChatRecord,
  },
  /** AI-700: task eval runs, platform-wide, keyed by their id (ADR-0245). Server-only. */
  taskEvals: { path: () => "taskEvals", schema: TaskEvalRun },
  /** AI-583: one row per system review run, keyed by its id (ADR-0218). */
  systemReviews: {
    path: (projectId: string) => `projects/${projectId}/systemReviews`,
    schema: SystemReviewRun,
  },
  /** AI-941: one change record per merged improvement, under its source's project (ADR-0507). */
  changeRecords: {
    path: (projectId: string) => `projects/${projectId}/changeRecords`,
    schema: ChangeRecord,
  },
  /** AI-1117: one Improve run per project per week, keyed by the week's Monday (ADR-0513). */
  improveRuns: {
    path: (projectId: string) => `projects/${projectId}/improveRuns`,
    schema: ImproveRun,
  },
  /** AI-593: one weekly "state of the system" summary per project, keyed by week (ADR-0230). */
  systemReviewSummaries: {
    path: (projectId: string) => `projects/${projectId}/systemReviewSummaries`,
    schema: SystemReviewSummary,
  },
  /** AI-323: one model-written summary per project per day (ADR-0137). */
  digestSummaries: {
    path: (projectId: string) => `projects/${projectId}/digestSummaries`,
    schema: DigestSummary,
  },
  /** AI-987: one record per stalled ticket, keyed by the ticket id; server-only. */
  stalls: {
    path: (projectId: string) => `projects/${projectId}/stalls`,
    schema: Stall,
  },
  /** AI-393: one sanitized logo per project, keyed by the project id; server-only. */
  projectLogos: { path: () => "projectLogos", schema: ProjectLogo },
  /** Summary writes started per UTC day across projects (ADR-0137), server-only: `{ count }`. */
  digestSummaryDays: { path: () => "digestSummaryDays" },
  oauthGrants: { path: () => "oauthGrants", schema: OAuthGrant },
  codeHostEvents: { path: () => "codeHostEvents", schema: CodeHostEvent },
  /** Per-project change counters (AI-222), server-only; read by `FirestoreProjectVersions`. */
  projectVersions: { path: () => "projectVersions" },
  /**
   * Per-project change signals (AI-841, ADR-0363): `{ version, readers }` only. The one
   * collection a browser may read (its uid in `readers`); written only by `FirestoreLiveSignals`.
   */
  liveSignals: { path: () => LIVE_SIGNALS_PATH },
  /** Who may read the signals: `all` holds `{ readers: { uid: email } }`. Server-only. */
  liveSignalReaders: { path: () => LIVE_SIGNAL_READERS_PATH },
  /** Web Push (M7.7), server-only; subscriptions keyed by SHA-256 of the endpoint, the rest by uid. */
  pushSubscriptions: { path: () => "pushSubscriptions", schema: PushSubscription },
  pushSettings: { path: () => "pushSettings", schema: PushSettings },
  pushSendStates: { path: () => "pushSendStates", schema: PushSendState },
  /** Singleton settings documents, e.g. `config/codeHost` (ADR-0043). */
  config: { path: () => "config" },
} as const;

/**
 * Zod-validated converter: rejects malformed documents on read and write. On read, older
 * documents go through `upgraders` (by the version they upgrade from) before validation.
 */
export function zodConverter<S extends z.ZodType<DocumentData>>(
  schema: S,
  upgraders: Partial<Record<number, Upgrader>> = {},
): FirestoreDataConverter<z.infer<S>> {
  return {
    toFirestore(value) {
      return { ...schema.parse(value), _v: SCHEMA_VERSION };
    },
    fromFirestore(snapshot: QueryDocumentSnapshot) {
      const { _v, ...data } = snapshot.data();
      return schema.parse(upgrade(data, _v, upgraders));
    },
  };
}

export function createFirestore(projectId: string): Firestore {
  // Application Default Credentials: the Cloud Run runtime SA in prod, your gcloud login locally.
  // Set FIRESTORE_EMULATOR_HOST to use the emulator.
  return new Firestore({ projectId, ignoreUndefinedProperties: true });
}

export function typedCollection<S extends z.ZodType<DocumentData>>(
  db: Firestore,
  path: string,
  schema: S,
  upgraders: Partial<Record<number, Upgrader>> = {},
): CollectionReference<z.infer<S>> {
  return db.collection(path).withConverter(zodConverter(schema, upgraders));
}
