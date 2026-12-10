import { taskEvalStoreContract } from "../testing/task-eval-store";
import { InMemoryTaskEvalStore } from "./task-eval-store";

taskEvalStoreContract("in-memory", async () => new InMemoryTaskEvalStore());
