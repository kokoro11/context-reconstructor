/** Render reconstruction notices and edit records as chat cards. */

import { stripVTControlCharacters } from "node:util";
import { contentText, type AssistantMessage } from "@earendil-works/pi-ai";
import type { EntryRenderOptions, ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { readRecord, RECORD_TYPE, type RecordData } from "./history.ts";
import type { PlanPrompt } from "./planner.ts";

export const NOTICE_TYPE = "context-reconstructor:notice";
type Tone = "info" | "warning" | "error";
const DETAILS = {
  request: { hint: "to view planning prompt" },
  script: { hint: "to view edit plan" },
  reply: { label: "Model reply", hint: "to view reply" },
  summary: { label: "Context summary", hint: "to view summary" },
} as const;
export type CardDetail = { kind: keyof typeof DETAILS; text: string };
export type ReconstructionOutcome = { status: "unchanged" | "cancelled" | "failed"; reason: string; detail?: CardDetail };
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

export function plainText(text: string): string {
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

function reconstructionStats({ edits, summary, rangeSummaries, stats }: RecordData): string {
  let dropped = 0;
  let summaries = (rangeSummaries?.length ?? 0) + Number(Boolean(summary));
  for (const [, edit] of edits) {
    if (edit === null) dropped++;
    else if (edit.summary) summaries++;
  }
  const changes = `${entryCount(dropped)} dropped, ${entryCount(edits.length - dropped)} truncated`;
  const written = `${summaries} ${summaries === 1 ? "summary" : "summaries"} written`;
  if (!stats) return `${changes}; ${written}`;

  const { kept, tokensBefore, tokensAfter } = stats;
  const counts = `${changes}; ${entryCount(kept)} kept, ${written}`;
  if (tokensBefore === null) return counts;
  const delta = tokensAfter - tokensBefore;
  const percent = tokensBefore ? Math.round(-delta / tokensBefore * 1000) / 10 : 0;
  return `${counts}; ${delta > 0 ? "+" : ""}${delta} tokens, ${percent}% compressed`;
}

function reconstructionDetail({ script, rangeSummaries, summary }: RecordData): CardDetail | undefined {
  if (typeof script === "string") return { kind: "script", text: script };
  const text = rangeSummaries?.map(([, body]) => body).concat(summary ?? []).join("\n\n") ?? summary;
  return text ? { kind: "summary", text } : undefined;
}

export function registerTranscript(pi: ExtensionAPI) {
  pi.registerEntryRenderer<Notice>(NOTICE_TYPE, (entry, options, theme) => {
    const notice = entry.data;
    if (typeof notice?.text !== "string") return undefined;
    const color = notice.tone === "error" || notice.tone === "warning" ? notice.tone : "customMessageText";
    return card(options, theme, notice.text, color, notice.detail);
  });

  pi.registerEntryRenderer(RECORD_TYPE, (entry, options, theme) => {
    const record = readRecord(entry.data);
    if (!record) return undefined;
    const detail = reconstructionDetail(record);
    const status = record.warning ? "Context partially reconstructed" : "Context reconstructed";
    const rate = record.stats?.cacheHitRate;
    const cache = typeof rate === "number" && Number.isFinite(rate) ? ` (CH${(100 * rate).toFixed(1)}%)` : "";
    return card(options, theme, `${status}: ${reconstructionStats(record)}.${cache}`, "customMessageText", detail, record.warning);
  });

  const notice = (text: string, tone: Tone = "info", detail?: CardDetail): void => {
    pi.appendEntry<Notice>(NOTICE_TYPE, { text, tone, detail });
  };
  return {
    notice,
    retry(attempt: number, maxAttempts: number, reason: string, detail?: CardDetail) {
      notice(`Attempt ${attempt}/${maxAttempts} rejected: ${reason}`, "error", detail);
    },
    finish({ status, reason, detail }: ReconstructionOutcome) {
      if (status === "failed") notice(`Reconstruction failed: ${reason}`, "error", detail);
      else notice(`Context unchanged: ${reason}`, "info", detail);
    },
  };
}
