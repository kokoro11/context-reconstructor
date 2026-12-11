/** Verify the planning prefix and cache use at Pi's provider boundary. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentText, getCurrentTools, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

function finalText(context: TranscriptContext): string {
  const message = context.messages.at(-1);
  assert.ok(message?.role === "user");
  return contentText(message.content);
}

test("default planning extends Pi's native request, reads its cache, and never executes planning tools", async () => {
  const { session, manager, faux, errors } = await fixture(false, undefined, { images: { autoResize: false } });
  try {
    session.setActiveToolsByName(["read", "bash"]);
    session.setThinkingLevel("high");
    const requests: TranscriptContext[] = [];
    const record = (context: TranscriptContext, options?: SimpleStreamOptions) => {
      requests.push(context);
      assert.equal(options?.sessionId, manager.getSessionId());
      assert.equal(options?.reasoning, "high");
      assert.notEqual(options?.cacheRetention, "none");
      return fauxAssistantMessage("#1 start\n#1 keep");
    };
    faux.setResponses([
      (context) => {
        requests.push(context);
        return fauxAssistantMessage([
          { ...fauxThinking("Reasoning"), thinkingSignature: "signed" },
          fauxToolCall("lookup", {}, { id: "lookup" }),
        ]);
      },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage("The lookup finished.");
      },
      (context, options) => {
        record(context, options);
        return fauxAssistantMessage([fauxToolCall("read", { path: "ignored.txt" }, { id: "unexpected" })], { stopReason: "toolUse" });
      },
      record,
    ]);
    await session.prompt("Check the attachment.", {
      images: [{
        type: "image", mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3uoAAAAASUVORK5CYII=",
      }],
    });
    await session.prompt("/reconstruct");
    const [, main, initial, retry] = requests;
    assert.deepEqual(initial.messages.slice(0, main.messages.length), main.messages);
    assert.deepEqual(getCurrentTools(initial.messages).map((tool) => tool.name), ["read", "bash"]);
    const user = main.messages[1];
    assert.ok(user.role === "user" && Array.isArray(user.content) && user.content.some((block) => block.type === "image"));
    assert.equal(main.messages[2]?.role, "assistant");
    assert.equal(main.messages[3]?.role, "toolResult");
    const answer = initial.messages.at(-2);
    assert.ok(answer?.role === "assistant");
    assert.deepEqual(answer.content, [fauxText("The lookup finished.")]);
    assert.deepEqual(retry.messages.slice(0, -1), initial.messages.slice(0, -1));
    assert.equal(finalText(retry), `${finalText(initial)}\n\nPrevious attempt rejected: The model did not finish the edit plan.`);
    const toolResults = manager.buildSessionProjection().messages.filter((message) => message.role === "toolResult");
    assert.deepEqual(toolResults.map((message) => message.toolCallId), ["lookup"]);
    const usage = manager.getBranch().find((entry) => entry.type === "usage" && entry.kind === RECORD_TYPE);
    assert.ok(usage?.type === "usage" && usage.usage.cacheRead > 0);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("a reused prefix drops images when image reading is turned off", async () => {
  const { session, faux, errors } = await fixture(false, undefined, { images: { autoResize: false } });
  try {
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage("Evidence."); },
      (context) => { requests.push(context); return fauxAssistantMessage("#1 start\n#1 keep"); },
    ]);
    await session.prompt("Inspect the attachment.", {
      images: [{
        type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3uoAAAAASUVORK5CYII=",
      }],
    });
    session.settingsManager.setBlockImages(true);
    await session.prompt("/reconstruct");
    const [sent, planning] = requests;
    const attachment = sent.messages[1];
    assert.ok(attachment.role === "user" && Array.isArray(attachment.content) && attachment.content[1]?.type === "image");
    assert.deepEqual(planning.messages.slice(0, sent.messages.length), [
      sent.messages[0],
      { ...attachment, content: [fauxText("Inspect the attachment."), fauxText("Image reading is disabled.")] },
    ]);
    assert.equal(planning.messages.at(-2)?.role, "assistant");
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("planning includes messages appended to the cache after the last provider request", async () => {
  const { session, manager, faux, errors } = await fixture(false);
  try {
    let planning!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      fauxAssistantMessage("#2 start\n#2 truncate :Short evidence."),
      fauxAssistantMessage("Reply after the last request."),
      (context) => {
        planning = context;
        return fauxAssistantMessage("#1 start\n#1 keep");
      },
    ]);
    await session.prompt("Initial request.");
    await session.prompt("/reconstruct");
    await session.prompt("Continue.");
    manager.appendMessage({ role: "user", content: "Not sent yet.", timestamp: Date.now() });
    await session.extensionRunner.emitContext(manager.buildSessionProjection().messages);

    await session.prompt("/reconstruct");
    assert.equal(answerText(planning), "Short evidence.\nReply after the last request.");
    assert.match(userText(planning), /^Initial request\.\nContinue\.\nNot sent yet\.\n/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
