import { prOutcomeStoreContract } from "../testing";
import { InMemoryPrOutcomeStore } from "./pr-outcomes";

prOutcomeStoreContract("in-memory", async (now) => new InMemoryPrOutcomeStore(now));
