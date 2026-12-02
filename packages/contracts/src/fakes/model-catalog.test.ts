import { modelCatalogStoreContract } from "../testing";
import { InMemoryModelCatalogStore } from "./model-catalog";

modelCatalogStoreContract("in-memory", async (now) => new InMemoryModelCatalogStore(now));
