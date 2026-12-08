import {
  systemReviewStoreContract,
  systemReviewSummaryStoreContract,
} from "../testing/system-review-store";
import { InMemorySystemReviewStore, InMemorySystemReviewSummaryStore } from "./system-review-store";

systemReviewStoreContract("in-memory", async () => new InMemorySystemReviewStore());

systemReviewSummaryStoreContract("in-memory", async () => new InMemorySystemReviewSummaryStore());
