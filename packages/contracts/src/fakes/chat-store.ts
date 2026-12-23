import { ItemStoredChat, type ChatAnchorRef } from "../entities/chat";
import type { ItemChatStore } from "../ports/chat-store";

/** In-memory ItemChatStore: one conversation per project and anchor, written atomically. */
export class InMemoryItemChatStore implements ItemChatStore {
  private readonly chats = new Map<string, ItemStoredChat>();

  private static id(projectId: string, anchor: ChatAnchorRef) {
    return `${projectId}\u0000${anchor}`;
  }

  async get(projectId: string, anchor: ChatAnchorRef): Promise<ItemStoredChat | null> {
    const chat = this.chats.get(InMemoryItemChatStore.id(projectId, anchor));
    return chat ? structuredClone(chat) : null;
  }

  async put(
    projectId: string,
    anchor: ChatAnchorRef,
    chat: ItemStoredChat | null,
    expectedRev: string | null,
  ): Promise<boolean> {
    const id = InMemoryItemChatStore.id(projectId, anchor);
    if ((this.chats.get(id)?.rev ?? null) !== expectedRev) return false;
    if (chat) this.chats.set(id, ItemStoredChat.parse(chat));
    else this.chats.delete(id);
    return true;
  }
}
