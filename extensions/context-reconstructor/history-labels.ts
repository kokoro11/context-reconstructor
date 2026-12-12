/** Preserve edit-index roles for generated history text without changing the messages sent to models. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

export type HistoryLabel =
  | { role: "THINK" | "SUMMARY" | "BASH" }
  | { role: "TOOLCALL" | "TOOLRESULT"; tool: string };
export type SavedLabel = [message: number, block: number, label: HistoryLabel];

const labels = new WeakMap<object, HistoryLabel>();
export const historyLabel = (value: object): HistoryLabel | undefined => labels.get(value);

export function labelHistory<T extends object>(value: T, label: HistoryLabel): T {
  labels.set(value, label);
  return value;
}

export function saveLabels(messages: AgentMessage[]): SavedLabel[] | undefined {
  let saved: SavedLabel[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const label = historyLabel(message);
    if (label) {
      (saved ??= []).push([i, -1, label]);
    } else if (message.role === "assistant") {
      for (let j = 0; j < message.content.length; j++) {
        const label = historyLabel(message.content[j]);
        if (label) {
          (saved ??= []).push([i, j, label]);
        }
      }
    }
  }
  return saved;
}

export function restoreLabels(messages: AgentMessage[], saved: unknown): void {
  if (!Array.isArray(saved)) {
    return;
  }
  for (const item of saved) {
    if (!Array.isArray(item)) {
      continue;
    }
    const [i, j, label] = item;
    if (!Number.isSafeInteger(i) || !Number.isSafeInteger(j) || !label || typeof label !== "object") {
      continue;
    }
    const message = messages[i];
    const target = j === -1 ? message : message?.role === "assistant" && message.content[j];
    if (target && (label.role === "THINK" || label.role === "SUMMARY" || label.role === "BASH" ||
        ((label.role === "TOOLCALL" || label.role === "TOOLRESULT") && typeof label.tool === "string"))) {
      labels.set(target, label);
    }
  }
}
