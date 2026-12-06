import { systemReviewStoreContract } from "../testing/system-review-store";
import { InMemorySystemReviewStore } from "./system-review-store";

systemReviewStoreContract("in-memory", async () => new InMemorySystemReviewStore());
