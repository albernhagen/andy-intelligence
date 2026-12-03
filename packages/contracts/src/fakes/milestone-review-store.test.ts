import { milestoneReviewStoreContract } from "../testing/milestone-review-store";
import { InMemoryMilestoneReviewStore } from "./milestone-review-store";

milestoneReviewStoreContract("in-memory", async () => new InMemoryMilestoneReviewStore());
