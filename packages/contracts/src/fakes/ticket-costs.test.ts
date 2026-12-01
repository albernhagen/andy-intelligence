import { ticketCostStoreContract } from "../testing";
import { InMemoryTicketCostStore } from "./ticket-costs";

ticketCostStoreContract("in-memory", async (now) => new InMemoryTicketCostStore(now));
