/** Display reconstruction cards, hint previews and checkpoints in Pi's conversation and tree. */

import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  InteractiveMode, type CustomEntry, type EntryRenderOptions, type ExtensionAPI, type ExtensionContext,
  type SessionTreeNode, type Theme, type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { checkpointCard, NOTICE_TYPE, readCheckpoint, RECORD_TYPE, type ResultCard } from "./checkpoint.ts";
import { PLAN_WINDOW_ERROR, type PlanPrompt } from "./planner.ts";
import type { PlannerModel } from "./request-context.ts";

type Tone = "info" | "warning" | "error";
const DETAILS = {
  request: { hint: "to view planning prompt" },
  script: { hint: "to view edit plan" },
  reply: { label: "Model reply", hint: "to view reply" },
} as const;
export type CardDetail = { kind: keyof typeof DETAILS; text: string };
type Notice = { text: string; tone: Tone; detail?: CardDetail };

function card(
  { expanded, keyHint }: EntryRenderOptions,
  theme: Theme,
  headline: string,
  color: ThemeColor,
  detail?: CardDetail,
  warning?: string,
): Box {
  const box = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
  const view = detail && typeof detail.text === "string" && Object.hasOwn(DETAILS, detail.kind) ? DETAILS[detail.kind] : undefined;
  const hint = view && !expanded ? keyHint("app.tools.expand", view.hint) : "";
  const label = theme.fg("customMessageLabel", "[reconstruct]");
  const title = theme.fg(color, plainText(headline));
  box.addChild(new Text(`${label} ${title}${hint ? ` (${hint})` : ""}`, 0, 0));
  if (warning) box.addChild(new Text(theme.fg("warning", plainText(warning)), 0, 0));
  if (expanded && view && detail) {
    box.addChild(new Spacer(1));
    if ("label" in view) box.addChild(new Text(theme.fg("customMessageLabel", view.label), 0, 0));
    box.addChild(new Text(theme.fg("customMessageText", plainText(detail.text)), 0, 0));
  }
  return box;
}

function plainText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function requestDetail({ guide, input, conversationLength }: PlanPrompt): CardDetail {
  const history = `${conversationLength} ${conversationLength === 1 ? "message" : "messages"} from the current conversation.`;
  const prefix = guide === undefined
    ? `[CONVERSATION PREFIX]\nPi's system instructions and tool definitions, followed by ${history}`
    : `[SYSTEM]\n${guide}\n\n[CONVERSATION]\n${history}`;
  return { kind: "request", text: `${prefix}\n\n[USER]\n${input}` };
}

export function replyDetail(response: AssistantMessage): CardDetail | undefined {
  const text = contentText(response.content, "");
  return text.trim() ? { kind: "reply", text } : undefined;
}

function entryCount(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"}`;
}

function reconstructionStats({ dropped, truncated, summaries, kept, tokensBefore, tokensAfter }: ResultCard): string {
  const changes = `${entryCount(dropped)} dropped, ${entryCount(truncated)} truncated`;
  const written = `${summaries} ${summaries === 1 ? "summary" : "summaries"} written`;
  const counts = `${changes}; ${entryCount(kept)} kept, ${written}`;
  const delta = tokensAfter - tokensBefore;
  const percent = tokensBefore ? Math.round(-delta / tokensBefore * 1000) / 10 : 0;
  return `${counts}; ${delta > 0 ? "+" : ""}${delta} tokens, ${percent}% compressed`;
}

export function registerTranscript(pi: ExtensionAPI) {
  pi.registerEntryRenderer<Notice>(NOTICE_TYPE, (entry, options, theme) => {
    const notice = entry.data;
    if (typeof notice?.text !== "string") return undefined;
    const color = notice.tone === "error" || notice.tone === "warning" ? notice.tone : "customMessageText";
    return card(options, theme, notice.text, color, notice.detail);
  });

  pi.registerEntryRenderer<ResultCard>(RECORD_TYPE, (entry, options, theme) => {
    const record = entry.data;
    if (!record || typeof record.script !== "string") return undefined;
    const detail = { kind: "script", text: record.script } as const;
    const status = record.warning ? "Context partially reconstructed" : "Context reconstructed";
    const rate = record.cacheHitRate;
    const cache = typeof rate === "number" && Number.isFinite(rate) ? ` (CH${(100 * rate).toFixed(1)}%)` : "";
    return card(options, theme, `${status}: ${reconstructionStats(record)}.${cache}`, "customMessageText", detail, record.warning);
  });

  return function notice(text: string, tone: Tone = "info", detail?: CardDetail): void {
    pi.appendEntry<Notice>(NOTICE_TYPE, { text, tone, detail });
  };
}

export function registerHintPreview(
  pi: ExtensionAPI, getPrompt: (ctx: ExtensionContext, model: PlannerModel, focus: string) => PlanPrompt | undefined,
): void {
  pi.registerCommand("reconstruct-ctx", {
    description: "Preview the current compaction hint without saving or sending it",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("The compaction hint preview requires Pi's interactive terminal.", "info");
        return;
      }
      const model = ctx.model;
      if (!model) {
        ctx.ui.notify("Select a model to preview its compaction hint.", "info");
        return;
      }
      const prompt = getPrompt(ctx, model, args.trim());
      if (!prompt) {
        ctx.ui.notify(PLAN_WINDOW_ERROR, "warning");
        return;
      }
      // Pi renders info notices in dim text in the chat, outside the session transcript.
      if (prompt.hint) ctx.ui.notify(plainText(prompt.hint), "info");
    },
  });
}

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
