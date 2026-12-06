/** Ask the current Pi model for an Edit-Script in an isolated request. */

import { contentText, normalizeContext, retryAssistantCall, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { CORRECTION_GUIDE, editGuide, MAX_PREVIEW_BYTES } from "./guidance.ts";
import { rowHead, rowTokens, type Row } from "./history.ts";
import { utf8Prefix } from "./prefix.ts";
import { planningOptions } from "./request-context.ts";
import { extractTextScript, type PlanRejection } from "./script.ts";

export const MAX_PLAN_ATTEMPTS = 3;

type PlanResponse = { response: AssistantMessage; script: string } |
  (PlanRejection & { response?: AssistantMessage; failed?: true });
type PlannerModel = NonNullable<ExtensionContext["model"]>;
type RequestOptions = {
  settings: SettingsManager;
  onRequest: (guide: string, input: string) => void;
};
type PromptOptions = { retryReason?: string; summaryGuide?: string };
type PlanPrompt = { guide: string; input: string; maxTokens: number };

function outputBudget(model: PlannerModel): number {
  return Math.min(4096, model.maxTokens, Math.floor(model.contextWindow / 4));
}

function inputBudget(model: PlannerModel, maxTokens: number, guide: string): number {
  return (model.contextWindow - maxTokens) * 2 - guide.length - 512;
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

export function buildPlanPrompt(
  model: PlannerModel,
  rows: readonly Row[],
  instructions: string,
  { retryReason, summaryGuide }: PromptOptions = {},
): (PlanPrompt & { hint: string }) | undefined {
  const maxTokens = outputBudget(model);
  if (maxTokens < 1) return undefined;
  const retry = retryReason ? `Previous attempt rejected: ${retryReason}\nWrite a new Edit-Script from scratch using the index below.\n\n` : "";
  const focus = instructions ? `User focus: ${JSON.stringify(instructions)}\n\n` : "";
  const prefix = `${retry}${focus}Compaction Hint:\n`;
  const guide = editGuide(summaryGuide);
  const hint = compressionHint(rows, inputBudget(model, maxTokens, guide) - prefix.length);
  return hint === undefined ? undefined : { guide, input: prefix + hint, maxTokens, hint };
}

export function requestScript(
  ctx: ExtensionContext,
  model: PlannerModel,
  rows: readonly Row[],
  signal: AbortSignal,
  instructions: string,
  options: PromptOptions & RequestOptions,
): Promise<PlanResponse> {
  const prompt = buildPlanPrompt(model, rows, instructions, options);
  if (!prompt) throw new Error("The history index exceeds the model's context window.");
  return submitScript(ctx, model, signal, prompt, options);
}

export function requestCorrection(
  ctx: ExtensionContext, model: PlannerModel, signal: AbortSignal, reason: string, script: string,
  options: RequestOptions,
): Promise<PlanResponse> | undefined {
  const maxTokens = outputBudget(model);
  const guide = CORRECTION_GUIDE;
  const input = `Validation error: ${reason}\n\nPrevious edit plan:\n${script}`;
  if (maxTokens < 1 || input.length > inputBudget(model, maxTokens, guide)) {
    return undefined;
  }
  return submitScript(ctx, model, signal, { guide, input, maxTokens }, options);
}

async function submitScript(
  ctx: ExtensionContext, model: PlannerModel, signal: AbortSignal, { guide, input, maxTokens }: PlanPrompt,
  { settings, onRequest }: RequestOptions,
): Promise<PlanResponse> {
  signal.throwIfAborted();
  const prompt = { role: "user" as const, content: input, timestamp: Date.now() };
  const request = normalizeContext({ systemPrompt: guide, messages: [prompt] });
  onRequest(guide, input);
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
  if (response.stopReason === "length") {
    return { response, reason: "The model reached its output limit before finishing the edit plan.", retry: "rewrite" };
  }
  if (response.stopReason !== "stop") {
    return { response, reason: "The model did not finish the edit plan.", retry: "rewrite" };
  }
  const script = extractTextScript(contentText(response.content, ""));
  return script === undefined
    ? { response, reason: "The model did not return an edit plan.", retry: "rewrite" }
    : { response, script };
}
