/** Exercise reconstruction through Pi's real request hooks with a scripted model. */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve, join } from "node:path";
import { test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type SessionEntry, type Theme,
} from "@earendil-works/pi-coding-agent";
import contextReconstructor from "../extensions/context-reconstructor/index.ts";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";

const LONG_ANSWER = "large evidence ".repeat(600);

async function fixture(automatic: boolean, previous?: SessionManager) {
  mkdirSync(".temp", { recursive: true });
  const cwd = previous?.getCwd() ?? mkdtempSync(resolve(".temp", "pi-test-"));
  const agentDir = join(cwd, "agent");
  const faux = fauxProvider({ models: [{ id: "editor", contextWindow: 8192, maxTokens: 2048 }] });
  const settings = SettingsManager.inMemory({
    compaction: { enabled: automatic, reserveTokens: 6692, keepRecentTokens: 200 },
    retry: { enabled: false },
  });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null,
    modelsStorePath: join(agentDir, "model-cache.json"), refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager: settings, extensionFactories: [contextReconstructor],
    noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    systemPrompt: "Fixed test instructions.",
  });
  await resourceLoader.reload();
  const manager = previous ?? SessionManager.create(cwd, join(cwd, "sessions"));
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel(), resourceLoader, sessionManager: manager,
    settingsManager: settings, noTools: "all",
  });
  const errors: unknown[] = [];
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;
  const renderEntry = (entry: SessionEntry, expanded = false, width = 132) => {
    if (entry.type !== "custom") return undefined;
    return session.extensionRunner.getEntryRenderer(entry.customType)?.(entry, {
      expanded, keyText: () => "ctrl+o", keyHint: (_key, description) => `ctrl+o ${description}`,
    }, theme)?.render(width).map((line) => line.slice(1).trimEnd()).join("\n").trim();
  };
  const chat: string[] = [];
  session.subscribe((event) => {
    if (event.type !== "entry_appended") return;
    const text = renderEntry(event.entry);
    if (text) chat.push(text);
  });
  await session.bindExtensions({
    mode: "tui",
    uiContext: session.extensionRunner.getUIContext(),
    onError: (error) => { errors.push(error); },
  });
  return { session, manager, faux, errors, chat, renderEntry };
}

function userText(context: TranscriptContext): string {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string" ? message.content
      : message.content.map((block) => block.type === "text" ? block.text : "").join(""))
    .join("\n");
}

function answerText(context: TranscriptContext): string {
  return context.messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.content)
    .map((block) => block.type === "text" ? block.text : "").join("\n");
}

function plan(script: string) {
  return fauxAssistantMessage(fauxToolCall("reconstruct", { script }));
}

function assertRequestCard(card: string | undefined, context: TranscriptContext) {
  assert.ok(card);
  const [system, user] = context.messages;
  assert.equal(context.messages.length, 2);
  assert.equal(system.role, "system");
  assert.equal(user.role, "user");
  assert.equal(typeof system.content, "string");
  assert.equal(typeof user.content, "string");
  const tools = JSON.stringify(system.toolsAdded, null, 2);
  assert.equal(card.slice(card.indexOf("\n") + 1).trimStart(),
    `[SYSTEM]\n${system.content}\n\n[TOOLS]\n${tools}\n\n[USER]\n${user.content}`);
}

test("automatic reconstruction replaces a rejected draft before sending the edited history", async () => {
  const { session, faux, manager, errors, chat, renderEntry } = await fixture(true);
  try {
    const requests: TranscriptContext[] = [];
    const longAnswer = "large evidence " + "🦉".repeat(5000);
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(longAnswer); },
      (context) => {
        requests.push(context);
        assertRequestCard(renderEntry(manager.getLeafEntry()!, true, 2048), context);
        return plan('start #2\ntruncate #2 "discarded evidence"\nsummary>\n<<<fail_current_reconstruct>>>');
      },
      (context) => {
        requests.push(context);
        assertRequestCard(renderEntry(manager.getLeafEntry()!, true, 2048), context);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return plan('start #2\ntruncate #2 "short evidence"\nsummary>\nimportant fact');
      },
      (context) => { requests.push(context); return fauxAssistantMessage("finished"); },
    ]);
    await session.prompt("original request");
    await session.prompt("new prompt");
    assert.equal(faux.getPendingResponseCount(), 0);
    const hint = userText(requests[1]);
    assert.match(hint, /#0 SYSTEM \[protected\]/);
    assert.match(hint, /#1 USER \[\d+ tok\] "original request"/);
    const preview = /^#2 ASSISTANT \[\d+ tok\] (".*")$/m.exec(hint)?.[1];
    assert.ok(preview);
    assert.equal(JSON.parse(preview), "large evidence " + "🦉".repeat(28) + "...");
    assert.match(hint, /#3 USER \[protected\]/);
    assert.deepEqual(requests[1].messages[0].role, "system");
    const rewrite = userText(requests[2]);
    assert.match(rewrite, /write a new edit-script from scratch/i);
    assert.ok(rewrite.endsWith(hint));
    assert.doesNotMatch(rewrite, /discarded evidence/);
    assert.deepEqual(requests[3].messages.slice(0, 2), requests[0].messages.slice(0, 2));
    assert.equal(answerText(requests[3]), "short evidence");
    assert.match(userText(requests[3]), /new prompt\n\[Context summary\]\nimportant fact/);
    assert.equal(requests[3].messages.some((m) => m.role === "assistant" && m.stopReason === "toolUse"), false);
    assert.equal(manager.getBranch().some((entry) => entry.type === "compaction"), false);
    assert.ok(chat.some((line) => /asking for a new plan/i.test(line)));
    assert.match(chat.at(-1) ?? "", /\[reconstruct\].*1 entry edited/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("manual edits survive restart, reindex summaries, and stay on the branch that owns them", async () => {
  const first = await fixture(false);
  let forkPoint: string;
  try {
    first.faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      plan('start #2\ntruncate #2 "manual evidence"\nsummary>\nfirst summary'),
    ]);
    await first.session.prompt("initial request");
    forkPoint = first.manager.getLeafId()!;
    await first.session.prompt("/reconstruct focus on evidence");
    assert.equal(first.faux.getPendingResponseCount(), 0);
    assert.equal(first.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE).length, 1);
    assert.deepEqual(first.errors, []);
  } finally {
    first.session.dispose();
  }

  const reloaded = SessionManager.open(first.manager.getSessionFile()!, join(first.manager.getCwd(), "sessions"));
  const { session, faux, manager, errors, renderEntry } = await fixture(false, reloaded);
  try {
    const savedCard = manager.getBranch().find((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE)!;
    assert.doesNotMatch(renderEntry(savedCard) ?? "", /first summary/);
    const expanded = renderEntry(savedCard, true) ?? "";
    assert.ok(expanded.includes('start #2\ntruncate #2 "manual evidence"\nsummary>\nfirst summary'));
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      (context) => { requests.push(context); return plan("start #3\ndrop #3"); },
      (context) => { requests.push(context); return fauxAssistantMessage("on the edited branch"); },
      (context) => { requests.push(context); return fauxAssistantMessage("on the original branch"); },
    ]);
    await session.prompt("/reconstruct");
    await session.prompt("continue here");
    await session.navigateTree(forkPoint);
    await session.prompt("continue there");

    assert.match(userText(requests[0]), /#3 SUMMARY \[\d+ tok\] "first summary"/);
    assert.doesNotMatch(userText(requests[1]), /first summary/);
    assert.equal(answerText(requests[1]), "manual evidence");
    assert.equal(answerText(requests[2]), LONG_ANSWER);
    assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("manual progress shows the complete model request and the result directly shows the Edit-Script", async () => {
  const { session, manager, faux, chat, renderEntry } = await fixture(false);
  try {
    let outgoing!: TranscriptContext;
    let chatDuringPlanning: string | undefined;
    faux.setResponses([
      fauxAssistantMessage("Evidence for the planner."),
      (context) => {
        chatDuringPlanning = chat.at(-1);
        assertRequestCard(renderEntry(manager.getLeafEntry()!, true, 2048), context);
        assert.match(userText(context), /User focus: "keep the evidence"\n\nCompression Hint:/);
        return fauxAssistantMessage('```text\nstart #2\ntruncate #2 "short evidence"\n```');
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct keep the evidence");
    assert.match(chatDuringPlanning ?? "", /\[reconstruct\].*ctrl\+o.*request/);
    assert.match(chat.at(-1) ?? "", /\[reconstruct\].*1 entry edited/);
    assert.match(renderEntry(manager.getLeafEntry()!, true) ?? "",
      /^\[reconstruct\] Context reconstructed: 1 entry edited\.\n\nstart #2\ntruncate #2 "short evidence"$/);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), "short evidence");
    assert.equal(userText(outgoing), "initial request\ncontinue");
  } finally {
    session.dispose();
  }
});

test("shows invalid tool arguments in chat and can apply a plan on the third attempt", async () => {
  const { session, manager, faux, chat, renderEntry } = await fixture(false);
  const malformed = { ...fauxToolCall("reconstruct", {}), argumentsError: 'Invalid JSON: {"script":' };
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      fauxAssistantMessage([fauxText("Here is the draft."), malformed]),
      (context) => {
        assert.match(userText(context), /invalid reconstruct tool call/);
        return fauxAssistantMessage(fauxToolCall("reconstruct", { script: "start #2\ndrop #2" }), { stopReason: "length" });
      },
      (context) => {
        assert.match(userText(context), /output limit/);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return plan('start #2\ntruncate #2 "usable evidence"');
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    const rejected = manager.getBranch().find((entry) => renderEntry(entry)?.includes("invalid reconstruct tool call"));
    assert.ok(rejected);
    assert.match(renderEntry(rejected) ?? "", /ctrl\+o.*reply/);
    const expanded = renderEntry(rejected, true) ?? "";
    assert.match(expanded, /Here is the draft\./);
    assert.match(expanded, /reconstruct/);
    assert.ok(expanded.includes(malformed.argumentsError));
    assert.match(chat.at(-1) ?? "", /1 entry edited/);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), "usable evidence");
  } finally {
    session.dispose();
  }
});

test("manual reconstruction explains in chat why it kept the context unchanged or failed", async () => {
  const { session, manager, faux, chat, renderEntry } = await fixture(false);
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      plan("start #2\nkeep #2"),
      plan("start #0\ndrop #0"),
      fauxAssistantMessage("The opening evidence looks useful."),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Scripted provider failure." }),
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /no conversation entries to edit/i);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /model chose to keep/i);
    assert.match(chat.at(-1) ?? "", /ctrl\+o.*edit plan/i);
    assert.match(renderEntry(manager.getLeafEntry()!, true) ?? "", /start #2\nkeep #2/);
    await session.prompt("/reconstruct");
    const skipped = manager.getBranch().find((entry) => renderEntry(entry)?.includes("Skipped invalid"));
    const missing = manager.getBranch().find((entry) => renderEntry(entry)?.includes("did not return an edit plan"));
    assert.ok(skipped);
    assert.match(renderEntry(skipped, true) ?? "", /start #0\ndrop #0/);
    assert.ok(missing);
    assert.match(renderEntry(missing, true) ?? "", /The opening evidence looks useful/);
    assert.match(chat.at(-1) ?? "", /Reconstruction failed: Scripted provider failure/);
    assert.equal(faux.getPendingResponseCount(), 1);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), LONG_ANSWER);
  } finally {
    session.dispose();
  }
});

test("opaque THINK rows show only provider text, when available, in the planning request", async () => {
  const { session, faux, errors } = await fixture(false);
  const opaque = { redacted: true, thinkingSignature: "opaque-provider-payload" };
  let hint = "";
  try {
    faux.setResponses([
      fauxAssistantMessage([
        { ...fauxThinking("[Reasoning redacted]"), ...opaque },
        { ...fauxThinking(""), thinkingSignature: "signature-without-text" },
        { ...fauxThinking("[Reasoning redacted]Supplied reasoning summary."), ...opaque },
      ]),
      (context) => { hint = userText(context); return plan("start #2\nkeep #2~4"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    assert.match(hint, /^#2 THINK \[0 tok\]$/m);
    assert.match(hint, /^#3 THINK \[0 tok\]$/m);
    assert.match(hint, /^#4 THINK \[\d+ tok\] "Supplied reasoning summary\."$/m);
    assert.doesNotMatch(hint, /Reasoning redacted|opaque-provider-payload|signature-without-text/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("requests one format correction before applying a plan without a start line", async () => {
  const { session, manager, faux, chat, renderEntry } = await fixture(false);
  const broken = "keep #0\ndrop #1~#2\nsummary>\nThe earlier exchange is complete.";
  const corrected = "start #1\ndrop #1~2\nsummary>\nThe earlier exchange is complete.";
  try {
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(LONG_ANSWER); },
      plan(broken),
      (context) => {
        assertRequestCard(renderEntry(manager.getLeafEntry()!, true, 2048), context);
        assert.match(userText(context), /first line must be start #N/i);
        assert.ok(userText(context).includes(broken));
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return plan(corrected);
      },
      (context) => { requests.push(context); return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("completed request");
    await session.prompt("/reconstruct");
    assert.ok(chat.some((line) => /asking for a corrected plan/i.test(line)));
    assert.match(chat.at(-1) ?? "", /2 entries edited/);
    await session.prompt("continue");
    assert.deepEqual(requests[1].messages[0], requests[0].messages[0]);
    assert.equal(answerText(requests[1]), "");
    assert.equal(userText(requests[1]), "[Context summary]\nThe earlier exchange is complete.\ncontinue");
  } finally {
    session.dispose();
  }
});

test("keeps the original history after three plans without a start line", async () => {
  const { session, faux, manager, chat } = await fixture(false);
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      fauxAssistantMessage("drop #2"),
      plan("keep #0\ndrop #2"),
      plan("keep #0\ndrop #2"),
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /first line must be start #N/i);
    assert.equal(faux.getPendingResponseCount(), 1);
    assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), LONG_ANSWER);
  } finally {
    session.dispose();
  }
});

test("a standalone rejection marker requests one fresh draft and a second rejection leaves history untouched", async () => {
  const { session, faux, manager, chat, errors } = await fixture(false);
  const marker = "<<<fail_current_reconstruct>>>";
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      plan("drop #2"),
      fauxAssistantMessage(marker),
      (context) => {
        const input = userText(context);
        assert.match(input, /write a new edit-script from scratch/i);
        assert.match(input, /User focus: "keep the evidence"/);
        assert.match(input, /#2 ASSISTANT/);
        return fauxAssistantMessage(`\`\`\`text\nstart #2\ndrop #2\nsummary>\n${marker}\n\`\`\``);
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct keep the evidence");
    assert.match(chat.at(-1) ?? "", /Reconstruction failed: The model flagged this edit plan/);
    assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), LONG_ANSWER);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("discard an in-flight plan when the active branch changes", async () => {
  const { session, faux, manager, errors } = await fixture(false);
  try {
    faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
    await session.prompt("first request");
    const original = manager.getLeafId()!;
    await session.prompt("second request");

    let start!: () => void;
    const started = new Promise<void>((resolveStart) => { start = resolveStart; });
    let finish!: (message: ReturnType<typeof plan>) => void;
    const delayed = new Promise<ReturnType<typeof plan>>((resolveResponse) => { finish = resolveResponse; });
    faux.setResponses([() => { start(); return delayed; }]);
    const reconstruction = session.prompt("/reconstruct");
    await started;
    await session.navigateTree(original);
    finish(plan("start #1\ndrop #1"));
    await reconstruction;

    assert.equal(manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
