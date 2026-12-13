import { ticketSnapshotStoreContract } from "../testing";
import { InMemoryTicketSnapshotStore } from "./ticket-snapshots";

ticketSnapshotStoreContract("in-memory", async () => new InMemoryTicketSnapshotStore());
