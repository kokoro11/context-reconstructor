/** Ask the current Pi model for an Edit-Script in an isolated request. */

import {
  contentText, normalizeContext, retryAssistantCall, type AssistantMessage, type Message, type TextContent, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionContext, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { editGuide, MAX_PREVIEW_BYTES } from "./guidance.ts";
import { renderHistory, rowHead, rowTokens, type Row } from "./history.ts";
import { contextTokens } from "./metrics.ts";
import { utf8Prefix } from "./prefix.ts";
import { planningOptions } from "./request-context.ts";
import { extractTextScript, type PlanRejection } from "./script.ts";

export const MAX_PLAN_ATTEMPTS = 3;
export const PLAN_WINDOW_ERROR = "The conversation and its edit index exceed the model's context window.";

type PlanResponse = { response: AssistantMessage; script: string } |
  (PlanRejection & { response?: AssistantMessage; draft?: string; failed?: true });
type PlannerModel = NonNullable<ExtensionContext["model"]>;
type RequestOptions = {
  settings: SettingsManager;
  onRequest: (guide: string, input: string, conversationLength: number) => void;
};
export type PreviousAttempt = { reason: string; draft?: string };
type PlanPrompt = { request: TranscriptContext; guide: string; input: string; hint: string; maxTokens: number };

function outputBudget(model: PlannerModel): number {
  return Math.min(4096, model.maxTokens, Math.floor(model.contextWindow / 4));
}

function shortestPreview(text: string): string {
  // A colon costs one byte with no escapes. Use quotes when raw text would
  // break the row, lose a character in UTF-8, or change in the terminal.
  if (!/[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff]/u.test(text)) return `:${text}`;

  const json = JSON.stringify(text).replace(/[\x7f-\x9f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  if (!text.includes('"')) return json;

  let double = 0;
  let single = 0;
  let backtick = 0;
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case '"': double++; break;
      case "'": single++; break;
      case "`": backtick++; break;
    }
  }
  if (double <= single && double <= backtick) return json;

  const delimiter = single <= backtick ? "'" : "`";
  // The three quoted forms cost the same apart from escapes for their delimiter.
  const body = json.slice(1, -1).replace(/\\.|['`]/g, (token) =>
    token === '\\"' ? '"' : token === delimiter ? `\\${token}` : token,
  );
  return delimiter + body + delimiter;
}

export function compressionHint(rows: readonly Row[], characterBudget: number): string | undefined {
  const heads: string[] = [];
  let headerLength = 0;
  let previews = 0;
  // Keep the protected #0 row in history so displayed targets retain their indices.
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const head = `#${i} ${row.role} ` + (row.protected ? "[protected]" : `[${rowTokens(row)} tok]`);
    heads.push(head);
    headerLength += head.length + (i === 1 ? 0 : 1);
    if (row.role !== "SYSTEM") previews++;
  }
  if (headerLength > characterBudget) return undefined;
  const room = Math.floor((characterBudget - headerLength) / Math.max(1, previews)) - 1; // Space before the literal.
  if (room < 1) return heads.join("\n");
  const limit = Math.min(MAX_PREVIEW_BYTES, Math.max(0, room - 4)); // Colon and ellipsis.
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.role === "SYSTEM") continue;
    const source = rowHead(row, limit + 1);
    if (row.role === "THINK" && !source) continue;
    const head = utf8Prefix(source, limit);
    const ellipsis = room >= 4 && head.length < source.length ? "..." : "";
    let preview = shortestPreview(head + ellipsis);
    if (preview.length > room) {
      // A JSON escape can take up to six characters per source byte.
      preview = shortestPreview(utf8Prefix(head, Math.floor((room - 5) / 6)) + "...");
    }
    heads[i - 1] += ` ${preview}`;
  }
  return heads.join("\n");
}

const BLOCKED_IMAGE: TextContent = { type: "text", text: "Image reading is disabled." };

function withoutImages(message: Message): Message {
  if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string" ||
      !message.content.some((block) => block.type === "image")) return message;
  const content: TextContent[] = [];
  for (const block of message.content) {
    const text = block.type === "image" ? BLOCKED_IMAGE : block;
    if (text.text !== BLOCKED_IMAGE.text || content.at(-1)?.text !== text.text) content.push(text);
  }
  return { ...message, content };
}

function planningConversation(rows: readonly Row[], blockImages: boolean | undefined): Message[] {
  // The separate request does not go through Pi's SDK image filter.
  const messages = convertToLlm(renderHistory(rows));
  let kept = 0;
  for (const message of messages) {
    if (message.role !== "system") messages[kept++] = blockImages ? withoutImages(message) : message;
  }
  messages.length = kept;
  return messages;
}

export function preparePlan(
  model: PlannerModel, rows: readonly Row[], instructions: string,
  { summaryGuide, blockImages }: { summaryGuide?: string; blockImages?: boolean },
) {
  const conversation = planningConversation(rows, blockImages);
  const guide = editGuide(summaryGuide);
  const maxTokens = outputBudget(model);
  const focus = instructions ? `User focus: ${JSON.stringify(instructions)}\n\n` : "";
  const prefix = `${focus}Compaction Hint:\n`;
  const hintBudget = (model.contextWindow - maxTokens - contextTokens(conversation)) * 2 - guide.length - prefix.length - 512;
  return function buildPrompt(previous?: PreviousAttempt): PlanPrompt | undefined {
    if (maxTokens < 1) return;
    let suffix = "";
    if (previous) {
      if (previous.draft !== undefined) suffix = `\n\nPrevious edit plan:\n${previous.draft}`;
      suffix += `\n\nPrevious attempt rejected: ${previous.reason}`;
    }
    const hint = compressionHint(rows, hintBudget - suffix.length);
    if (hint === undefined) return;
    const input = prefix + hint + suffix;
    const request = normalizeContext({ systemPrompt: guide, messages: conversation });
    request.messages.push({ role: "user", content: input, timestamp: Date.now() });
    return { request, guide, input, hint, maxTokens };
  };
}

export async function requestScript(
  ctx: ExtensionContext, model: PlannerModel, signal: AbortSignal, { request, guide, input, maxTokens }: PlanPrompt,
  { settings, onRequest }: RequestOptions,
): Promise<PlanResponse> {
  signal.throwIfAborted();
  onRequest(guide, input, request.messages.length - 2);
  const options = { ...planningOptions(ctx, settings, signal), maxTokens };
  let response: AssistantMessage;
  try {
    response = await retryAssistantCall(
      () => ctx.modelRegistry.streamSimple(model, request, options).result(),
      settings.getRetrySettings(), signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    return { reason: error instanceof Error ? error.message : String(error), failed: true };
  }
  signal.throwIfAborted();

  if (response.stopReason === "error") {
    return { response, reason: response.errorMessage ?? "The model could not plan reconstruction.", failed: true };
  }
  const script = extractTextScript(contentText(response.content, ""));
  if (response.stopReason !== "stop") {
    const reason = response.stopReason === "length"
      ? "The model reached its output limit before finishing the edit plan."
      : "The model did not finish the edit plan.";
    return { response, draft: script, reason, retry: true };
  }
  return script === undefined
    ? { response, reason: "The model did not return an edit plan.", retry: true }
    : { response, script };
}
