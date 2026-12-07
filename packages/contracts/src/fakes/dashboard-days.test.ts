import { dashboardDayStoreContract } from "../testing";
import { InMemoryDashboardDayStore } from "./dashboard-days";

dashboardDayStoreContract("in-memory", async () => new InMemoryDashboardDayStore());
