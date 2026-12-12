/** Render native reconstruction checkpoints in Pi's tree and transcript. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  InteractiveMode, type CustomEntry, type ExtensionContext, type SessionTreeNode,
} from "@earendil-works/pi-coding-agent";
import { checkpointCard, readCheckpoint } from "./checkpoint.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];
type View = { sessionManager: ReadonlySessionManager; addCustomEntryToChat(entry: CustomEntry): void };
type ShowTree = (this: View, initialSelectedId?: string) => void;
type AddMessage = (this: View, message: AgentMessage, options?: { messageId?: string }) => void;
const host = InteractiveMode.prototype as unknown as {
  showTreeSelector?: ShowTree;
  addMessageToChat?: AddMessage;
  addCustomEntryToChat?: View["addCustomEntryToChat"];
};
const sessions = new WeakMap<ReadonlySessionManager, number>();
let subscriptions = 0;
let restoreTree: (() => void) | undefined;

function showCheckpoints(tree: SessionTreeNode[]): SessionTreeNode[] {
  const pending = tree.slice();
  while (pending.length) {
    const node = pending.pop()!;
    const entry = node.entry;
    const record = readCheckpoint(entry);
    if (record) {
      const { tokensBefore, tokensAfter } = record.result;
      node.entry = {
        type: "custom_message", id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp,
        customType: "reconstruct", display: false,
        content: `${tokensBefore.toLocaleString()} → ${tokensAfter.toLocaleString()} tokens`,
      };
    }
    for (const child of node.children) pending.push(child);
  }
  return tree;
}

export function bindCheckpointView(manager: ReadonlySessionManager): (() => void) | undefined {
  if (!restoreTree) {
    const showTree = host.showTreeSelector;
    const addMessage = host.addMessageToChat;
    if (typeof showTree !== "function" || typeof addMessage !== "function" ||
        typeof host.addCustomEntryToChat !== "function") return;
    const show: ShowTree = function (initialSelectedId) {
      const manager = this.sessionManager;
      if (!sessions.has(manager)) return showTree.call(this, initialSelectedId);
      const getTree = manager.getTree;
      const original = Object.getOwnPropertyDescriptor(manager, "getTree");
      manager.getTree = () => showCheckpoints(getTree.call(manager));
      try {
        // Pi reads the tree synchronously. Its selection callback later looks
        // up the original record by ID, so the checkpoint never acts as a message.
        showTree.call(this, initialSelectedId);
      } finally {
        if (original) Object.defineProperty(manager, "getTree", original);
        else Reflect.deleteProperty(manager, "getTree");
      }
    };
    const add: AddMessage = function (message, options) {
      const manager = this.sessionManager;
      if (message.role === "compactionSummary" && message.summary === "" && sessions.has(manager)) {
        const source = options?.messageId ? manager.getEntry(options.messageId) : manager.buildContextEntries()[0];
        const card = checkpointCard(source);
        if (card) {
          this.addCustomEntryToChat(card);
          return;
        }
      }
      addMessage.call(this, message, options);
    };
    host.showTreeSelector = show;
    host.addMessageToChat = add;
    restoreTree = () => {
      if (host.showTreeSelector === show) host.showTreeSelector = showTree;
      if (host.addMessageToChat === add) host.addMessageToChat = addMessage;
    };
  }
  sessions.set(manager, (sessions.get(manager) ?? 0) + 1);
  subscriptions++;
  return () => {
    const remaining = sessions.get(manager)! - 1;
    if (remaining) sessions.set(manager, remaining);
    else sessions.delete(manager);
    if (--subscriptions === 0) {
      restoreTree!();
      restoreTree = undefined;
    }
  };
}
