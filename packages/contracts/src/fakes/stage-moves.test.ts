import { stageMoveStoreContract } from "../testing";
import { InMemoryStageMoveStore } from "./stage-moves";

stageMoveStoreContract("in-memory", async () => new InMemoryStageMoveStore());
