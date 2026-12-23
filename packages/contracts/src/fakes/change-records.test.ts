import { changeRecordStoreContract } from "../testing/change-record-store";
import { InMemoryChangeRecordStore } from "./change-records";

changeRecordStoreContract("in-memory", async () => new InMemoryChangeRecordStore());
