/** Show existing edit records as checkpoints in Pi 1.8.0's native tree. */

import {
  InteractiveMode, VERSION, type ExtensionAPI, type ExtensionContext, type SessionTreeNode,
} from "@earendil-works/pi-coding-agent";
import { readRecord, RECORD_TYPE } from "./history.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];
type ShowTree = (this: { sessionManager: ReadonlySessionManager }, initialSelectedId?: string) => void;
const host = InteractiveMode.prototype as unknown as { showTreeSelector?: ShowTree };
const sessions = new WeakMap<ReadonlySessionManager, number>();
let subscriptions = 0;
let restoreTree: (() => void) | undefined;

function showCheckpoints(tree: SessionTreeNode[]): SessionTreeNode[] {
  const pending = tree.slice();
  while (pending.length) {
    const node = pending.pop()!;
    const entry = node.entry;
    if (entry.type === "custom" && entry.customType === RECORD_TYPE) {
      const record = readRecord(entry.data);
      if (record) {
        const before = record.stats?.tokensBefore;
        const after = record.stats?.tokensAfter;
        node.entry = {
          type: "custom_message", id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp,
          customType: "reconstruct", display: false,
          content: typeof before === "number" && typeof after === "number"
            ? `${before.toLocaleString()} → ${after.toLocaleString()} tokens`
            : "Context reconstructed",
        };
      }
    }
    for (const child of node.children) pending.push(child);
  }
  return tree;
}

function showCheckpointsFor(manager: ReadonlySessionManager): (() => void) | undefined {
  if (!restoreTree) {
    const showTree = host.showTreeSelector;
    if (typeof showTree !== "function") return;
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
    host.showTreeSelector = show;
    restoreTree = () => {
      if (host.showTreeSelector === show) host.showTreeSelector = showTree;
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

export function registerTreeCheckpoints(pi: ExtensionAPI): void {
  // Other versions retain Pi's own All-filter view of custom records.
  if (VERSION !== "1.8.0") return;
  let release: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") release = showCheckpointsFor(ctx.sessionManager);
  });
  pi.on("session_shutdown", () => {
    release?.();
    release = undefined;
  });
}
