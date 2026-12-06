/** Render reconstruction notices and edit records as chat cards. */

import { stripVTControlCharacters } from "node:util";
import { contentText, getSystemMessageText, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import type { EntryRenderOptions, ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { readRecord, RECORD_TYPE, type RecordData } from "./history.ts";

export const NOTICE_TYPE = "context-reconstructor:notice";
type Tone = "info" | "warning" | "error";
const DETAILS = {
  index: { hint: "to view index" },
  request: { hint: "to view request" },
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

export function requestDetail({ messages }: TranscriptContext): CardDetail {
  const sections: string[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      sections.push(`[SYSTEM]\n${getSystemMessageText(message)}`);
      if (message.toolsAdded?.length) sections.push(`[TOOLS]\n${JSON.stringify(message.toolsAdded, null, 2)}`);
    } else if (message.role === "user") {
      sections.push(`[USER]\n${contentText(message.content)}`);
    } else {
      sections.push(`[${message.role.toUpperCase()}]\n${JSON.stringify(message, null, 2)}`);
    }
  }
  return { kind: "request", text: sections.join("\n\n") };
}

export function replyDetail(response: AssistantMessage): CardDetail | undefined {
  const sections: string[] = [];
  for (const block of response.content) {
    if (block.type === "text" && block.text.trim()) {
      sections.push(block.text);
    } else if (block.type === "toolCall") {
      sections.push(`[TOOLCALL ${block.name}]\n${block.argumentsError ?? JSON.stringify(block.arguments, null, 2)}`);
    }
  }
  return sections.length ? { kind: "reply", text: sections.join("\n\n") } : undefined;
}

function entryCount(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"}`;
}

function reconstructionStats({ edits, summary, stats }: RecordData): string {
  let dropped = 0;
  let summaries = summary ? 1 : 0;
  for (const [, edit] of edits) {
    if (edit === null) dropped++;
    else if (edit.summary) summaries++;
  }
  const changes = `${entryCount(dropped)} dropped, ${entryCount(edits.length - dropped)} truncated`;
  const written = `${summaries} ${summaries === 1 ? "summary" : "summaries"} written`;
  if (!stats) return `${changes}; ${written}`;

  const { kept, tokensBefore, tokensAfter } = stats;
  const delta = tokensAfter - tokensBefore;
  const percent = tokensBefore ? Math.round(-delta / tokensBefore * 1000) / 10 : 0;
  return `${changes}; ${entryCount(kept)} kept, ${written}; ${delta > 0 ? "+" : ""}${delta} tokens, ${percent}% compressed`;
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
    const detail: CardDetail | undefined = typeof record.script === "string"
      ? { kind: "script", text: record.script }
      : record.summary ? { kind: "summary", text: record.summary } : undefined;
    const status = record.warning ? "Context partially reconstructed" : "Context reconstructed";
    return card(options, theme, `${status}: ${reconstructionStats(record)}.`, "customMessageText", detail, record.warning);
  });

  const notice = (text: string, tone: Tone = "info", detail?: CardDetail): void => {
    pi.appendEntry<Notice>(NOTICE_TYPE, { text, tone, detail });
  };
  return {
    notice,
    index(text: string, headline = "Asking the model for an edit plan…") {
      notice(headline, "info", { kind: "index", text });
    },
    retry(attempt: number, maxAttempts: number, reason: string, detail?: CardDetail) {
      notice(`Attempt ${attempt}/${maxAttempts} rejected: ${reason}`, "error", detail);
    },
    finish({ status, reason, detail }: ReconstructionOutcome) {
      if (status === "failed") notice(`Reconstruction failed: ${reason}`, "error", detail);
      else notice(`Context unchanged: ${reason}`, "info", detail);
    },
  };
}

export type ReconstructionTranscript = ReturnType<typeof registerTranscript>;
