/** Render reconstruction activity in Pi's chat using model-invisible session entries. */

import { stripVTControlCharacters } from "node:util";
import type { EntryRenderOptions, ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { readRecord, RECORD_TYPE } from "./history.ts";

export const NOTICE_TYPE = "context-reconstructor:notice";
type Tone = "info" | "warning" | "error";
const DETAILS = {
  index: { label: "History index sent to the model", hint: "to view index" },
  script: { label: "Model's proposed edit plan (Edit-Script)", hint: "to view edit plan" },
  reply: { label: "Model reply", hint: "to view reply" },
  summary: { label: "Context summary", hint: "to view summary" },
} as const;
export type CardDetail = { kind: keyof typeof DETAILS; text: string };
type Notice = { text: string; tone: Tone; detail?: CardDetail };

function card(
  { expanded, keyHint }: EntryRenderOptions,
  theme: Theme,
  headline: string,
  color: ThemeColor,
  detail?: CardDetail,
): Box {
  const box = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
  const view = detail && typeof detail.text === "string" && Object.hasOwn(DETAILS, detail.kind) ? DETAILS[detail.kind] : undefined;
  const hint = view && !expanded ? keyHint("app.tools.expand", view.hint) : "";
  const label = theme.fg("customMessageLabel", "[reconstruct]");
  const title = theme.fg(color, plainText(headline));
  box.addChild(new Text(`${label} ${title}${hint ? ` (${hint})` : ""}`, 0, 0));
  if (expanded && view && detail) {
    box.addChild(new Spacer(1));
    box.addChild(new Text(theme.fg("customMessageLabel", view.label), 0, 0));
    box.addChild(new Text(theme.fg("customMessageText", plainText(detail.text)), 0, 0));
  }
  return box;
}

function plainText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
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
    const count = record.edits.length;
    const parts: string[] = [];
    if (count) parts.push(`${count} ${count === 1 ? "entry" : "entries"} edited`);
    if (record.summary) parts.push("summary added");
    const detail: CardDetail | undefined = typeof record.script === "string"
      ? { kind: "script", text: record.script }
      : record.summary ? { kind: "summary", text: record.summary } : undefined;
    return card(options, theme, `Context reconstructed: ${parts.join(", ")}.`, "customMessageText", detail);
  });

  return (text: string, tone: Tone = "info", detail?: CardDetail): void => {
    pi.appendEntry<Notice>(NOTICE_TYPE, { text, tone, detail });
  };
}
