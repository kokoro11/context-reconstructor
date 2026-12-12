/** Create an isolated Pi session, scripted provider, and transcript renderer for integration tests. */
/// <reference lib="es2024.promise" />

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import type { TestContext } from "node:test";
import { contentText, type Api, type Model, type Provider, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionFactory, type ExtensionUIContext, type SessionEntry, type Theme,
} from "@earendil-works/pi-coding-agent";
import contextReconstructor from "../extensions/context-reconstructor/index.ts";
import { checkpointCard } from "../extensions/context-reconstructor/checkpoint.ts";

export const LONG_ANSWER = "large evidence ".repeat(600);
export const IMAGE = {
  type: "image" as const, mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3uoAAAAASUVORK5CYII=",
};

interface SessionOptions {
  previous?: SessionManager;
  createUI?: (session: AgentSession) => ExtensionUIContext;
  provider?: Provider;
  model?: Model<Api>;
  extensions?: ExtensionFactory[];
}

export async function fixture(t: TestContext, automatic: boolean, config?: object, options: SessionOptions = {}) {
  const { previous, createUI, provider, model, extensions = [] } = options;
  mkdirSync(".temp", { recursive: true });
  const cwd = previous?.getCwd() ?? mkdtempSync(resolve(".temp", "pi-test-"));
  const agentDir = join(cwd, "agent");
  const faux = fauxProvider({ models: [{ id: "editor", reasoning: true, contextWindow: 8192, maxTokens: 2048 }] });
  const defaults = {
    compaction: { enabled: automatic, reserveTokens: 6692 },
    defaultThinkingLevel: "off" as const,
    retry: { enabled: false },
  };
  let settings: SettingsManager;
  if (config) {
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(defaults), { flag: "wx" });
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify(config), { flag: "wx" });
    settings = SettingsManager.create(cwd, agentDir);
  } else {
    settings = SettingsManager.inMemory(defaults);
  }
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(agentDir, "model-cache.json"), refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(provider ?? faux.provider);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager: settings, extensionFactories: [contextReconstructor, ...extensions],
    noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    systemPrompt: "Fixed test instructions.",
  });
  await resourceLoader.reload();
  const manager = previous ?? SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: model ?? faux.getModel(), resourceLoader, sessionManager: manager,
    settingsManager: settings, noTools: "builtin",
  });
  const errors: unknown[] = [];
  t.after(() => {
    session.dispose();
    assert.deepEqual(errors, []);
  });
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;
  const renderEntry = (source: SessionEntry, expanded = false, width = 132) => {
    const entry = checkpointCard(source) ?? source;
    if (entry.type !== "custom") {
      return;
    }
    const options = { expanded, keyText: () => "ctrl+o", keyHint: (_key: string, description: string) => `ctrl+o ${description}` };
    const component = session.extensionRunner.getEntryRenderer(entry.customType)?.(entry, options, theme);
    return component?.render(width).map((line) => line.slice(1).trimEnd()).join("\n").trim();
  };
  const chat: string[] = [];
  session.subscribe((event) => {
    if (event.type !== "entry_appended") return;
    const text = renderEntry(event.entry);
    if (text) chat.push(text);
  });
  await session.bindExtensions({
    mode: "tui",
    uiContext: createUI?.(session) ?? session.extensionRunner.getUIContext(),
    onError: (error) => { errors.push(error); },
  });
  return { session, manager, faux, chat, renderEntry };
}

export function hintText(context: TranscriptContext): string {
  const hint = context.messages.at(-1);
  assert.ok(hint?.role === "user");
  return contentText(hint.content);
}

export const userText = (context: TranscriptContext) =>
  context.messages.filter((m) => m.role === "user").map((m) => contentText(m.content, "")).join("\n");

export const answerText = (context: TranscriptContext) =>
  context.messages.filter((m) => m.role === "assistant").map((m) => contentText(m.content)).filter(Boolean).join("\n");
