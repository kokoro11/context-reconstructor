/** Ask the current Pi model for an Edit-Script in an isolated request. */

import { normalizeContext, uuidv7, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CORRECTION_GUIDE, editGuide, MAX_PREVIEW_BYTES } from "./guidance.ts";
import { rowHead, rowTokens, type Row } from "./history.ts";
import { utf8Prefix } from "./prefix.ts";
import { extractTextScript, REJECT_MARKER, type PlanRejection } from "./script.ts";
import { freeformInput, RECONSTRUCT_TOOL } from "./tool-input.ts";

const TOOL = {
  name: RECONSTRUCT_TOOL,
  description: "Submit the raw Edit-Script for this exact index.",
  ...freeformInput,
};

export const MAX_PLAN_ATTEMPTS = 3;

type PlanResponse = { response: AssistantMessage; script: string } | (PlanRejection & { response?: AssistantMessage });
type PlannerModel = NonNullable<ExtensionContext["model"]>;
type OnRequest = (request: TranscriptContext) => void;

function outputBudget(model: PlannerModel): number {
  return Math.min(4096, model.maxTokens, Math.floor(model.contextWindow / 4));
}

function inputBudget(model: PlannerModel, maxTokens: number, guide: string): number {
  return (model.contextWindow - maxTokens) * 2 - guide.length - 512;
}

export function compressionHint(rows: readonly Row[], characterBudget: number): string | undefined {
  const heads: string[] = [];
  let headerLength = 0;
  let previews = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const head = `#${i} ${row.role} ` + (row.protected ? "[protected]" : `[${rowTokens(row)} tok]`);
    heads.push(head);
    const showPreview = row.role !== "SYSTEM";
    headerLength += head.length + (showPreview ? 4 : 1);
    if (showPreview) previews++;
  }
  if (headerLength > characterBudget) return undefined;
  // The input budget covers JSON escapes and the ellipsis in addition to the UTF-8 prefix.
  const room = Math.floor((characterBudget - headerLength) / Math.max(1, previews));
  const limit = Math.min(MAX_PREVIEW_BYTES, Math.max(0, room - 3));
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.role === "SYSTEM") continue;
    const source = rowHead(row, limit + 1);
    if (row.role === "THINK" && !source && !row.protected) continue;
    const head = utf8Prefix(source, limit);
    let quoted = JSON.stringify(head.length < source.length && room >= 3 ? head + "..." : head);
    if (quoted.length > room + 2) {
      quoted = JSON.stringify(utf8Prefix(head, Math.floor((room - 3) / 6)) + "...");
    }
    heads[i] += " " + quoted;
  }
  return heads.join("\n");
}

export function buildPlanPrompt(
  model: PlannerModel,
  rows: readonly Row[],
  instructions: string,
  { retryReason, summaryGuide }: { retryReason?: string; summaryGuide?: string } = {},
): { guide: string; input: string; maxTokens: number } | undefined {
  const maxTokens = outputBudget(model);
  if (maxTokens < 1) return undefined;
  const retry = retryReason ? `Previous attempt rejected: ${retryReason}\nWrite a new Edit-Script from scratch using the index below.\n\n` : "";
  const focus = instructions ? `User focus: ${JSON.stringify(instructions)}\n\n` : "";
  const prefix = `${retry}${focus}This is not a user message! You should reconstruct now.\nCompaction Hint:\n`;
  const guide = editGuide(summaryGuide);
  const hint = compressionHint(rows, inputBudget(model, maxTokens, guide) - prefix.length);
  return hint === undefined ? undefined : { guide, input: prefix + hint, maxTokens };
}

export function requestScript(
  ctx: ExtensionContext,
  model: PlannerModel,
  rows: readonly Row[],
  signal: AbortSignal,
  instructions: string,
  { onRequest, retryReason, summaryGuide }: { onRequest?: OnRequest; retryReason?: string; summaryGuide?: string } = {},
): Promise<PlanResponse> {
  const prompt = buildPlanPrompt(model, rows, instructions, { retryReason, summaryGuide });
  if (!prompt) throw new Error("The history index exceeds the model's context window.");
  return submitScript(ctx, model, signal, prompt.guide, prompt.input, prompt.maxTokens, onRequest);
}

export function requestCorrection(
  ctx: ExtensionContext, model: PlannerModel, signal: AbortSignal, reason: string, script: string,
  onRequest?: OnRequest,
): Promise<PlanResponse> | undefined {
  const maxTokens = outputBudget(model);
  const input = `Validation error: ${reason}\n\nPrevious edit plan:\n${script}`;
  if (maxTokens < 1 || input.length > inputBudget(model, maxTokens, CORRECTION_GUIDE)) {
    return undefined;
  }
  return submitScript(ctx, model, signal, CORRECTION_GUIDE, input, maxTokens, onRequest);
}

async function submitScript(
  ctx: ExtensionContext, model: PlannerModel, signal: AbortSignal, systemPrompt: string, input: string, maxTokens: number,
  onRequest?: OnRequest,
): Promise<PlanResponse> {
  signal.throwIfAborted();
  const request = normalizeContext({
    systemPrompt,
    messages: [{ role: "user", content: input, timestamp: Date.now() }],
    tools: [TOOL],
  });
  onRequest?.(request);
  let response: AssistantMessage;
  try {
    response = await ctx.modelRegistry.streamSimple(
      model, request, { signal, maxTokens, cacheRetention: "none", sessionId: uuidv7() },
    ).result();
  } catch (error) {
    signal.throwIfAborted();
    return { reason: error instanceof Error ? error.message : String(error), retry: "rewrite" };
  }
  signal.throwIfAborted();

  if (response.stopReason === "error") {
    return { response, reason: response.errorMessage ?? "The model could not plan reconstruction.", retry: "rewrite" };
  }
  const plan = readReply(response);
  if ("script" in plan && plan.script.includes(REJECT_MARKER)) return plan;
  if (response.stopReason === "length") {
    return { response, reason: "The model reached its output limit before finishing the edit plan.", retry: "rewrite" };
  }
  if (response.stopReason !== "toolUse" && response.stopReason !== "stop") {
    return { response, reason: "The model did not finish the edit plan.", retry: "rewrite" };
  }
  return plan;
}

function readReply(response: AssistantMessage): PlanResponse {
  const calls = response.content.filter((block) => block.type === "toolCall");
  if (calls.length) {
    const call = calls[0];
    const script = call.arguments.input;
    if (calls.length === 1 && call.name === TOOL.name && !call.argumentsError && typeof script === "string" && script.trim()) {
      return { response, script };
    }
    return { response, reason: "The model returned an invalid reconstruct tool call.", retry: "rewrite" };
  }
  let text = "";
  for (const block of response.content) {
    if (block.type === "text") text += block.text;
  }
  const script = extractTextScript(text);
  return script === undefined
    ? { response, reason: "The model did not return an edit plan.", retry: "rewrite" }
    : { response, script };
}
