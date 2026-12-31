// Part of the run service (AI-727: split from runs.ts).
import { RunReports } from "./report";

/**
 * Agent runs (M1.6a: Claude Code executor, ARCHITECTURE §7.1–7.2, §9). Andy starts a run on a
 * ticket; the executor dispatches it; the run fetches its instructions and reports back,
 * proving on every call that it is the run that was dispatched.
 *
 * The methods live in one module per concern, each class extending the one before it:
 * `base` (state and shared helpers), `dispatch`, `ticket-checks`, `start`, `live-check`, `tasks`,
 * `callbacks`, `watchdog`, `runner-wait` and `report`. A module calls only methods from its own
 * class or the ones below it.
 */
export class RunService extends RunReports {}
