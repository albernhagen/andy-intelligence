import type { ChatAnchorRef, ItemStoredChat } from "../entities/chat";

// ── ItemChatStore ────────────────────────────────────────────────────────────
// Chat with Andy Intelligence (AI-645, ADR-0234): one stored conversation per project and
// anchor. Storage only; `ItemChatService` is its one caller.

export interface ItemChatStore {
  /** The anchor's conversation, or null. */
  get(projectId: string, anchor: ChatAnchorRef): Promise<ItemStoredChat | null>;
  /**
   * Writes the anchor's conversation (null: removes it) only while the stored one's `rev` is
   * `expectedRev` (null: only when there is none). Atomic. Returns whether it wrote.
   */
  put(
    projectId: string,
    anchor: ChatAnchorRef,
    chat: ItemStoredChat | null,
    expectedRev: string | null,
  ): Promise<boolean>;
}
