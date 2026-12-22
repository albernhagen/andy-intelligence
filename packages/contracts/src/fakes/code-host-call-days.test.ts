import { codeHostCallDayStoreContract } from "../testing";
import { InMemoryCodeHostCallDayStore } from "./code-host-call-days";

codeHostCallDayStoreContract("in-memory", async () => new InMemoryCodeHostCallDayStore());
