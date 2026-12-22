import { stallStoreContract } from "../testing/stall";
import { InMemoryStallStore } from "./stall";

stallStoreContract("in-memory", async () => new InMemoryStallStore());
