/** Exercise busy reconstruction, pending prompts, and Escape through Pi's SDK. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function watchEditor(session: Awaited<ReturnType<typeof fixture>>["session"]) {
  const ui = session.extensionRunner.getUIContext();
  let widget: (Component & { dispose?(): void }) | undefined;
  let input: Parameters<typeof ui.onTerminalInput>[0] | undefined;
  let overlay = false;
  ui.setWidget = (_key, content) => {
    widget?.dispose?.();
    widget = typeof content === "function" ? content(
      { requestRender() {}, hasOverlay: () => overlay } as TUI,
      { fg: (_color: string, text: string) => text } as Theme,
    ) : undefined;
  };
  ui.onTerminalInput = (handler) => {
    input = handler;
    return () => { input = undefined; };
  };
  return {
    message: () => widget?.render(100).join(" ").trim(),
    key: (data: string) => input?.(data),
    listening: () => input !== undefined,
    showOverlay: (visible: boolean) => { overlay = visible; },
  };
}

test("a concurrent prompt waits for manual reconstruction and sees the edited history", async () => {
  const { session, manager, faux, errors } = await fixture(false);
  const plan = deferred<ReturnType<typeof fauxAssistantMessage>>();
  const started = deferred<void>();
  const queued = deferred<void>();
  const editor = watchEditor(session);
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
    const reconstruction = session.prompt("/reconstruct");
    await started.promise;
    assert.match(editor.message() ?? "", /Reconstructing context.*Esc to cancel/);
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
    assert.equal(editor.message(), undefined);
    assert.equal(editor.listening(), false);
    assert.deepEqual(errors, []);
  } finally {
    plan.resolve(fauxAssistantMessage(""));
    session.dispose();
  }
});

test("Escape cancels automatic reconstruction without dropping Pi's queued follow-up", async () => {
  const { session, manager, faux, chat, errors } = await fixture(true);
  const plan = deferred<ReturnType<typeof fauxAssistantMessage>>();
  const started = deferred<void>();
  const editor = watchEditor(session);
  try {
    let outgoing: TranscriptContext | undefined;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      () => { started.resolve(); return plan.promise; },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    const run = session.prompt("initial request");
    await started.promise;
    assert.match(editor.message() ?? "", /Reconstructing context/);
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
    assert.equal(editor.message(), undefined);
    assert.equal(editor.listening(), false);
    assert.deepEqual(errors, []);
  } finally {
    plan.resolve(fauxAssistantMessage(""));
    session.dispose();
  }
});
