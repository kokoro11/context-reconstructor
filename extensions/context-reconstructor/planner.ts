/** Ask the current Pi model for an Edit-Script in an isolated request. */

import { contentText, normalizeContext, retryAssistantCall, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { editGuide } from "./guidance.ts";
import { rowImageCount, rowPreviewHead, rowTokens, type Row } from "./history.ts";
import { jsonLength, memoizeJsonLength } from "./json-shape.ts";
import { utf8Prefix } from "./prefix.ts";
import { planningOptions, type PlannerModel, type PlanningSource } from "./request-context.ts";
import { extractTextScript, type PlanRejection } from "./script.ts";
import { messageTokens } from "./token-size.ts";

export const MAX_PREVIEW_BYTES = 128;
export const MAX_PLAN_ATTEMPTS = 3;
export const PLAN_WINDOW_ERROR = "The conversation and its edit index exceed the model's context window.";

type PlanResponse = { response: AssistantMessage; script: string } |
  (PlanRejection & { response?: AssistantMessage; draft?: string; failed?: true });
type RequestOptions = {
  settings: SettingsManager;
  onRequest: (prompt: PlanPrompt) => void;
};
export type PreviousAttempt = { reason: string; draft?: string };
export type PlanPrompt = {
  request: TranscriptContext; guide?: string; input: string; hint: string; maxTokens: number; conversationLength: number;
};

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

function prepareCompressionHint(rows: readonly Row[], size: typeof jsonLength) {
  const heads: string[] = [];
  let headerLength = 0;
  let previews = 0;
  // Keep the protected #0 row in history so displayed targets retain their indices.
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    let head = `#${i} ${row.role} ` + (row.protected ? "[protected]" : `[${rowTokens(row, size)} tok]`);
    const images = rowImageCount(row);
    if (images) head += ` [${images} images]`;
    heads.push(head);
    headerLength += head.length + (i === 1 ? 0 : 1);
    if (row.role !== "SYSTEM") previews++;
  }
  let hint: string | undefined;
  return function renderHint(characterBudget: number): string | undefined {
    // The preceding draft changes the budget, not the indexed conversation.
    if (hint !== undefined && hint.length <= characterBudget) return hint;
    if (headerLength > characterBudget) return undefined;
    const room = Math.floor((characterBudget - headerLength) / Math.max(1, previews)) - 1; // Space before the literal.
    if (room < 1) {
      hint = heads.join("\n");
      return hint;
    }
    const lines = heads.slice();
    const limit = Math.min(MAX_PREVIEW_BYTES, Math.max(0, room - 4)); // Colon and ellipsis.
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (row.role === "SYSTEM") continue;
      const source = rowPreviewHead(row, limit + 1);
      if (row.role === "THINK" && !source) continue;
      const head = utf8Prefix(source, limit);
      const ellipsis = room >= 4 && head.length < source.length ? "..." : "";
      let preview = shortestPreview(head + ellipsis);
      if (preview.length > room) {
        // A JSON escape can take up to six characters per source byte.
        preview = shortestPreview(utf8Prefix(head, Math.floor((room - 5) / 6)) + "...");
      }
      lines[i - 1] += ` ${preview}`;
    }
    hint = lines.join("\n");
    return hint;
  };
}

export function compressionHint(rows: readonly Row[], characterBudget: number, size = jsonLength): string | undefined {
  return prepareCompressionHint(rows, size)(characterBudget);
}

export function preparePlan(
  { model, messages, prefixMode }: PlanningSource, rows: readonly Row[], instructions: string, summaryGuide?: string,
) {
  const conversation = prefixMode ? messages : messages.filter((message) => message.role !== "system");
  const size = memoizeJsonLength();
  let conversationLength = 0;
  let conversationTokens = 0;
  for (let i = 0; i < conversation.length; i++) {
    const message = conversation[i];
    if (message.role !== "system") conversationLength++;
    conversationTokens += messageTokens(message, size);
  }
  const maxTokens = outputBudget(model);

  let systemPrompt: string | undefined = undefined;
  let prefix = "";
  if(prefixMode)
    prefix += `!!This is not a user message!!\nDO NOT continue the conversation or call tools. Use the following instructions to plan a context reconstruction.\n\n${editGuide(summaryGuide)}\n\n`;
  else
    systemPrompt = editGuide(summaryGuide);
  if(instructions)
    prefix += `User focus: ${JSON.stringify(instructions)}\n\n`;
  prefix += "Now write the Edit-Script based on the Compaction Hint provided below.\nCompaction Hint:\n";

  const hintBudget = (model.contextWindow - maxTokens - conversationTokens) * 2 - (systemPrompt?.length ?? 0) - prefix.length - 512;
  const renderHint = prepareCompressionHint(rows, size);
  return function buildPrompt(previous?: PreviousAttempt): PlanPrompt | undefined {
    if (maxTokens < 1)
      return;
    let suffix = "";
    if (previous) {
      if (previous.draft !== undefined)
        suffix += `\n\nPrevious edit plan:\n${previous.draft}`;
      suffix += `\n\nPrevious attempt rejected: ${previous.reason}`;
    }
    const hint = renderHint(hintBudget - suffix.length);
    if (hint === undefined)
      return;
    const input = prefix + hint + suffix;
    const user = { role: "user" as const, content: input, timestamp: Date.now() };
    const request = normalizeContext({ systemPrompt, messages: [...conversation, user] });
    return { request, guide: systemPrompt, input, hint, maxTokens, conversationLength };
  };
}

export async function requestScript(
  ctx: ExtensionContext, source: PlanningSource, signal: AbortSignal, prompt: PlanPrompt,
  { settings, onRequest }: RequestOptions,
): Promise<PlanResponse> {
  signal.throwIfAborted();
  onRequest(prompt);
  const { request, input, maxTokens } = prompt;
  const options = planningOptions(ctx, settings, signal, source, input, maxTokens);
  let response: AssistantMessage;
  try {
    response = await retryAssistantCall(
      () => ctx.modelRegistry.streamSimple(source.model, request, options).result(),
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
