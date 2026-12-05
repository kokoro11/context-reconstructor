/** Render reconstruction activity in Pi's chat using model-invisible session entries. */

import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { readRecord, RECORD_TYPE } from "./history.ts";

export const NOTICE_TYPE = "context-reconstructor:notice";
type Tone = "info" | "warning" | "error";
type Notice = { text: string; tone: Tone };

function card(theme: Theme, headline: string): Box {
  const box = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
  box.addChild(new Text(theme.fg("customMessageLabel", "[reconstruct]") + " " + headline, 0, 0));
  return box;
}

function plainText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function registerTranscript(pi: ExtensionAPI) {
  pi.registerEntryRenderer<Notice>(NOTICE_TYPE, (entry, _options, theme) => {
    const notice = entry.data;
    if (typeof notice?.text !== "string") return undefined;
    const color = notice.tone === "error" || notice.tone === "warning" ? notice.tone : "customMessageText";
    return card(theme, theme.fg(color, plainText(notice.text)));
  });

  pi.registerEntryRenderer(RECORD_TYPE, (entry, { expanded, keyHint }, theme) => {
    const record = readRecord(entry.data);
    if (!record) return undefined;
    const count = record.edits.length;
    const parts: string[] = [];
    if (count) parts.push(`${count} ${count === 1 ? "entry" : "entries"} edited`);
    if (record.summary) parts.push("summary added");
    const heading = theme.fg("customMessageText", `Context reconstructed: ${parts.join(", ")}.`);
    const hint = record.summary && !expanded ? keyHint("app.tools.expand", "to expand") : "";
    const box = card(theme, hint ? `${heading} (${hint})` : heading);
    if (record.summary && expanded) {
      box.addChild(new Spacer(1));
      box.addChild(new Text(theme.fg("customMessageText", plainText(record.summary)), 0, 0));
    }
    return box;
  });

  return (text: string, tone: Tone = "info"): void => {
    pi.appendEntry<Notice>(NOTICE_TYPE, { text, tone });
  };
}
