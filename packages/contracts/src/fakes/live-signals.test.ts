import { liveSignalsContract } from "../testing/live-signals";
import { InMemoryLiveSignals } from "./live-signals";

liveSignalsContract("in-memory", async () => new InMemoryLiveSignals());
