import { fileLeaseStoreContract } from "../testing";
import { InMemoryFileLeaseStore } from "./file-leases";

fileLeaseStoreContract("in-memory", async () => new InMemoryFileLeaseStore());
