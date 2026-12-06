/** Exercise busy reconstruction, pending prompts, and Escape through Pi's SDK. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
  CustomEditor, getSelectListTheme, initTheme, InteractiveMode,
  type AgentSession, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Container, getKeybindings, type TUI } from "@earendil-works/pi-tui";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function watchEditor() {
  let input: Parameters<ExtensionUIContext["onTerminalInput"]>[0] | undefined;
  let overlay = false;
  initTheme("dark");
  const ui = { requestRender() {}, hasOverlay: () => overlay, terminal: { rows: 30 } } as TUI;
  const editor = new CustomEditor(ui, { borderColor: (text) => text, selectList: getSelectListTheme() },
    getKeybindings() as ConstructorParameters<typeof CustomEditor>[2], { embedWorkingStatus: true });
  const widgetContainerAbove = new Container();
  return {
    createUI(session: AgentSession): ExtensionUIContext {
      const host = Object.assign(Object.create(InteractiveMode.prototype), {
        runtimeHost: { session }, ui, editor, defaultEditor: editor, options: { tuiMode: "regular" },
        statusContainer: new Container(), workingVisible: true, defaultWorkingMessage: "Working",
        widgetContainerAbove, widgetContainerBelow: new Container(),
        extensionWidgetsAbove: new Map(), extensionWidgetsBelow: new Map(),
        addExtensionTerminalInputListener(handler: typeof input) {
          input = handler;
          return () => { input = undefined; };
        },
      });
      session.subscribe((event) => {
        if (event.type === "agent_start") host.showWorkingStatusIndicator();
        if (event.type === "agent_end") host.clearStatusIndicator("working");
      });
      return host.createExtensionUIContext();
    },
    border: () => stripVTControlCharacters(editor.render(100)[0]),
    above: () => stripVTControlCharacters(widgetContainerAbove.render(100).join("\n")),
    setDraft: (text: string) => editor.setText(text),
    draft: () => editor.getText(),
    key: (data: string) => input?.(data),
    listening: () => input !== undefined,
    showOverlay: (visible: boolean) => { overlay = visible; },
  };
}

test("a concurrent prompt waits for manual reconstruction and sees the edited history", async () => {
  const editor = watchEditor();
  const { session, manager, faux, errors } = await fixture(false, undefined, undefined, editor.createUI);
  const plan = deferred<ReturnType<typeof fauxAssistantMessage>>();
  const started = deferred<void>();
  const queued = deferred<void>();
  try {
    session.extensionRunner.getUIContext().notify = (message) => {
      if (message.includes("queued")) queued.resolve();
    };
    let outgoing: TranscriptContext | undefined;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      () => { started.resolve(); return plan.promise; },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    const firstEntry = manager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")!;
    const idleBorder = editor.border();
    editor.setDraft("unsent draft");
    const reconstruction = session.prompt("/reconstruct");
    await started.promise;
    assert.match(editor.border(), /^── . Reconstructing context.*Esc to cancel.*─$/);
    assert.doesNotMatch(editor.above(), /Reconstructing context/);
    assert.equal(editor.key("x"), undefined);
    assert.deepEqual(await session.navigateTree(firstEntry.id), { cancelled: true });
    const next = session.prompt("continue");
    await queued.promise;
    assert.equal(outgoing, undefined);
    assert.equal(manager.buildSessionProjection().messages.at(-1)?.role, "assistant");

    plan.resolve(fauxAssistantMessage("#2 start\n#2 truncate :shortened evidence"));
    await Promise.all([reconstruction, next]);
    assert.ok(outgoing);
    assert.equal(answerText(outgoing), "shortened evidence");
    assert.equal(userText(outgoing), "initial request\ncontinue");
    assert.equal(editor.border(), idleBorder);
    assert.equal(editor.draft(), "unsent draft");
    assert.equal(editor.listening(), false);
    assert.deepEqual(errors, []);
  } finally {
    plan.resolve(fauxAssistantMessage(""));
    session.dispose();
  }
});

test("Escape cancels automatic reconstruction without dropping Pi's queued follow-up", async () => {
  const editor = watchEditor();
  const { session, manager, faux, chat, errors } = await fixture(true, undefined, undefined, editor.createUI);
  const plan = deferred<ReturnType<typeof fauxAssistantMessage>>();
  const started = deferred<void>();
  try {
    let outgoing: TranscriptContext | undefined;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      () => { started.resolve(); return plan.promise; },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    const idleBorder = editor.border();
    const run = session.prompt("initial request");
    await started.promise;
    assert.match(editor.border(), /^── . Reconstructing context/);
    await session.prompt("follow-up request", { streamingBehavior: "followUp" });
    assert.equal(session.pendingMessageCount, 1);
    assert.equal(outgoing, undefined);
    editor.showOverlay(true);
    assert.equal(editor.key("\x1b"), undefined);
    editor.showOverlay(false);
    assert.deepEqual(editor.key("\x1b"), { consume: true });
    plan.resolve(fauxAssistantMessage("#2 start\n#2 truncate :discarded draft"));
    await run;

    assert.ok(outgoing);
    assert.equal(answerText(outgoing), LONG_ANSWER);
    assert.equal(userText(outgoing), "initial request\nfollow-up request");
    assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    assert.ok(chat.some((line) => line.includes("Reconstruction was cancelled.")));
    assert.equal(editor.border(), idleBorder);
    assert.equal(editor.listening(), false);
    assert.deepEqual(errors, []);
  } finally {
    plan.resolve(fauxAssistantMessage(""));
    session.dispose();
  }
});

test("automatic reconstruction during a request restores Pi's working indicator", async () => {
  const editor = watchEditor();
  const { session, faux, errors } = await fixture(true, undefined, {
    "context-reconstructor": { noMidRunTrigger: false },
  }, editor.createUI);
  try {
    const borders: string[] = [];
    const idleBorder = editor.border();
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      () => {
        borders.push(editor.border());
        return fauxAssistantMessage("#2 start\n#2 truncate :shortened evidence");
      },
      () => {
        borders.push(editor.border());
        return fauxAssistantMessage("continued");
      },
    ]);
    await session.prompt("initial request");
    await session.prompt("continue");

    assert.equal(borders.length, 2);
    assert.match(borders[0], /^── . Reconstructing context/);
    assert.match(borders[1], /^── . Working /);
    assert.equal(editor.border(), idleBorder);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
