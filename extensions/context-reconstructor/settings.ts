/** Read effective Pi settings for triggers, planning mode, guidance, and protected history. */

import { DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Trigger =
  | { type: "default" | "never" }
  | { type: "context-threshold" | "context-tokens" | "reserve-tokens"; value: number };

export interface ReconstructorSettings {
  trigger: Trigger;
  noMidRunTrigger: boolean;
  prefixMode: boolean;
  summaryGuide?: string;
  protectedMessages: ReadonlySet<string>;
}

export const DEFAULT_SETTINGS: ReconstructorSettings = {
  trigger: { type: "default" },
  noMidRunTrigger: true,
  prefixMode: true,
  protectedMessages: new Set(),
};

const PROTECTED_MESSAGE_SELECTORS = ["USER", "ASSISTANT", "ASSISTANT:mid", "ASSISTANT:end", "THINK", "TOOL", "SUMMARY"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTrigger(input: unknown): Trigger | undefined {
  if (!isObject(input)) return undefined;
  const { type, value } = input;
  if (type === "default" || type === "never") return { type };
  if (typeof value !== "number") return undefined;
  if (type === "context-threshold" && value > 0 && value <= 100) return { type, value };
  if (type === "context-tokens" && Number.isSafeInteger(value) && value > 0) return { type, value };
  if (type === "reserve-tokens" && Number.isSafeInteger(value) && value >= 0) return { type, value };
  return undefined;
}

function parseProtectedMessages(input: unknown, warn: (message: string) => void): ReadonlySet<string> {
  if (!Array.isArray(input)) {
    warn("context-reconstructor.protectedMessages must be an array.");
    return DEFAULT_SETTINGS.protectedMessages;
  }
  const messages = new Set<string>();
  let invalid = false;
  for (const value of input) {
    if (typeof value === "string" && (PROTECTED_MESSAGE_SELECTORS.includes(value) || /^TOOL:\S+$/.test(value))) {
      messages.add(value);
    } else {
      invalid = true;
    }
  }
  if (invalid) {
    warn(`Ignored invalid entries in context-reconstructor.protectedMessages. Use ${PROTECTED_MESSAGE_SELECTORS.join(", ")}, or TOOL:<name>.`);
  }
  return messages;
}

export function readSettings(pi: ExtensionAPI, warn: (message: string) => void): ReconstructorSettings {
  const effective = pi.getSettings();
  const raw = "context-reconstructor" in effective ? effective["context-reconstructor"] : undefined;
  const settings = { ...DEFAULT_SETTINGS };
  if (raw !== undefined && !isObject(raw)) warn("context-reconstructor must be an object. Using extension defaults.");
  if (isObject(raw)) {
    if (typeof raw.noMidRunTrigger === "boolean") settings.noMidRunTrigger = raw.noMidRunTrigger;
    else if (raw.noMidRunTrigger !== undefined) warn("context-reconstructor.noMidRunTrigger must be a boolean. Automatic checks wait for run boundaries.");
    if (typeof raw.prefixMode === "boolean") settings.prefixMode = raw.prefixMode;
    else if (raw.prefixMode !== undefined) warn("context-reconstructor.prefixMode must be a boolean. Using prefix mode.");
    if (typeof raw.summaryGuide === "string") settings.summaryGuide = raw.summaryGuide;
    else if (raw.summaryGuide !== undefined) warn("context-reconstructor.summaryGuide must be a string. Using the built-in guide.");
    if (raw.protectedMessages !== undefined) settings.protectedMessages = parseProtectedMessages(raw.protectedMessages, warn);
    if (raw.trigger !== undefined) {
      const trigger = parseTrigger(raw.trigger);
      if (trigger) settings.trigger = trigger;
      else warn("Invalid context-reconstructor.trigger. Using Pi's compaction settings.");
    }
  }
  const flag = pi.getFlag("reconstruct-threshold");
  if (typeof flag === "string") {
    const value = Number(flag);
    if (!/^\d+$/.test(flag) || !Number.isSafeInteger(value) || value < 1) {
      warn("--reconstruct-threshold requires a positive integer. Using settings.");
    } else if (settings.trigger.type !== "never") {
      settings.trigger = { type: "context-tokens", value };
    }
  }
  return settings;
}

export function threshold(trigger: Trigger, pi: ExtensionAPI, model: ExtensionContext["model"]): number {
  if (!model) return Infinity;
  switch (trigger.type) {
    case "never": return Infinity;
    case "context-threshold": return model.contextWindow * (trigger.value / 100);
    case "context-tokens": return trigger.value;
    case "reserve-tokens": return model.contextWindow - trigger.value;
    case "default": {
      const { compaction } = pi.getSettings();
      if (compaction?.enabled === false) return Infinity;
      const reserve = compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens
        ?? compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
      return model.contextWindow - reserve;
    }
  }
}
