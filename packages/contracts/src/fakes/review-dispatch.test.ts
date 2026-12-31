import { reviewDispatchLedgerContract } from "../testing/review-dispatch";
import { InMemoryReviewDispatchLedger } from "./review-dispatch";

reviewDispatchLedgerContract("in-memory", async () => new InMemoryReviewDispatchLedger());
