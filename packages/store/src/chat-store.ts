import type { Firestore } from "@google-cloud/firestore";
import type { ChatAnchorRef, ItemChatStore, ItemStoredChat } from "@andy/contracts";
import { collections, typedCollection } from "./firestore";

/**
 * ItemChatStore on Firestore (AI-645, ADR-0234), server-only (the rules deny every client
 * access): `projects/{projectId}/chats/{anchor}`, the anchor string as the document id (`project`,
 * `ticket:AI-7`, `run:<id>`, `milestone:<id>`; none holds a `/`). `put` checks `rev` inside a
 * transaction. Nothing here logs.
 */
export class FirestoreItemChatStore implements ItemChatStore {
  constructor(private readonly db: Firestore) {}

  private ref(projectId: string, anchor: ChatAnchorRef) {
    return typedCollection(
      this.db,
      collections.chats.path(projectId),
      collections.chats.schema,
    ).doc(anchor);
  }

  async get(projectId: string, anchor: ChatAnchorRef): Promise<ItemStoredChat | null> {
    return (await this.ref(projectId, anchor).get()).data()?.chat ?? null;
  }

  async put(
    projectId: string,
    anchor: ChatAnchorRef,
    chat: ItemStoredChat | null,
    expectedRev: string | null,
  ): Promise<boolean> {
    const ref = this.ref(projectId, anchor);
    return this.db.runTransaction(async (tx) => {
      const stored = (await tx.get(ref)).data();
      if ((stored?.chat.rev ?? null) !== expectedRev) return false;
      if (chat) tx.set(ref, { anchor, chat });
      else tx.delete(ref);
      return true;
    });
  }
}
