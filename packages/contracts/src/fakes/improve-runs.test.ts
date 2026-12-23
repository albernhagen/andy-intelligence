import { improveRunStoreContract } from "../testing/improve-run-store";
import { InMemoryImproveRunStore } from "./improve-runs";

improveRunStoreContract("in-memory", async () => new InMemoryImproveRunStore());
