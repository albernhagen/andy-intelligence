import { itemChatStoreContract } from "../testing/chat-store";
import { InMemoryItemChatStore } from "./chat-store";

itemChatStoreContract("in-memory", async () => new InMemoryItemChatStore());
