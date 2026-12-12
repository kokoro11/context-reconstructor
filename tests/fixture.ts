/** Create an isolated Pi session, scripted provider, and transcript renderer for integration tests. */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import type { Api, Model, Provider, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionFactory, type ExtensionUIContext, type SessionEntry, type Theme,
} from "@earendil-works/pi-coding-agent";
import contextReconstructor from "../extensions/context-reconstructor/index.ts";
import { checkpointCard } from "../extensions/context-reconstructor/checkpoint.ts";

export const LONG_ANSWER = "large evidence ".repeat(600);

export async function fixture(
  automatic: boolean, previous?: SessionManager, config?: object,
  createUI?: (session: AgentSession) => ExtensionUIContext,
  custom?: { provider: Provider; model: Model<Api>; extensions?: ExtensionFactory[] },
) {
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
  modelRuntime.registerNativeProvider(custom?.provider ?? faux.provider);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager: settings, extensionFactories: [contextReconstructor, ...(custom?.extensions ?? [])],
    noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    systemPrompt: "Fixed test instructions.",
  });
  await resourceLoader.reload();
  const manager = previous ?? SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: custom?.model ?? faux.getModel(), resourceLoader, sessionManager: manager,
    settingsManager: settings, noTools: "builtin",
  });
  const errors: unknown[] = [];
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;
  const renderEntry = (source: SessionEntry, expanded = false, width = 132) => {
    const entry = checkpointCard(source) ?? source;
    const options = { expanded, keyText: () => "ctrl+o", keyHint: (_key: string, description: string) => `ctrl+o ${description}` };
    const runner = session.extensionRunner;
    const component = entry.type === "custom"
      ? runner.getEntryRenderer(entry.customType)?.(entry, options, theme)
      : entry.type === "custom_message" && entry.display
        ? runner.getMessageRenderer(entry.customType)?.({
          ...entry, role: "custom", timestamp: Date.parse(entry.timestamp),
        }, { ...options, outputPad: 1 }, theme)
        : undefined;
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
  return { session, manager, faux, errors, chat, renderEntry };
}

export function userText(context: TranscriptContext): string {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string" ? message.content
      : message.content.map((block) => block.type === "text" ? block.text : "").join(""))
    .join("\n");
}

export function answerText(context: TranscriptContext): string {
  return context.messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.content)
    .filter((block) => block.type === "text")
    .map((block) => block.text).join("\n");
}
