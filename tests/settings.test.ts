/** Exercise settings.json triggers and the model-driven reconstruction tool through Pi. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentText, getCurrentSystemMessage, getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

for (const trigger of [
  { type: "context-threshold", value: 20 },
  { type: "context-tokens", value: 1500 },
  { type: "reserve-tokens", value: 6692 },
]) {
  test(`${trigger.type} can trigger reconstruction independently of Pi compaction`, async () => {
    const { session, faux, errors } = await fixture(false, undefined, { "context-reconstructor": { trigger } });
    try {
      let outgoing!: TranscriptContext;
      faux.setResponses([
        fauxAssistantMessage(LONG_ANSWER),
        (context) => {
          assert.ok(userText(context).startsWith(
            "This is not a user message! You should reconstruct now.\nCompaction Hint:\n",
          ));
          return fauxAssistantMessage(fauxToolCall("reconstruct", { script: 'start #2\ntruncate #2 "evidence"' }));
        },
        (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
      ]);
      await session.prompt("first request");
      await session.prompt("continue");
      assert.equal(answerText(outgoing), "evidence");
      assert.deepEqual(errors, []);
    } finally {
      session.dispose();
    }
  });
}

test("never disables automatic reconstruction and summaryGuide replaces the isolated planner's guide", async () => {
  const summaryGuide = "Write only the decisions and the next command.";
  const { session, faux, errors } = await fixture(true, undefined, {
    "context-reconstructor": { trigger: { type: "never" }, summaryGuide },
  });
  try {
    let planner!: TranscriptContext;
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
      (context) => {
        planner = context;
        return fauxAssistantMessage(fauxToolCall("reconstruct", { script: "start #2\nkeep #2" }));
      },
    ]);
    await session.prompt("first request");
    await session.prompt("next request");
    assert.equal(answerText(outgoing), LONG_ANSWER);
    await session.prompt("/reconstruct");
    const system = getSystemMessageText(getCurrentSystemMessage(planner.messages)!);
    assert.ok(system.includes(summaryGuide));
    assert.doesNotMatch(system, /For longer summaries/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("tool mode keeps the system and tools stable across a threshold and a model-driven edit", async () => {
  const summaryGuide = "Write only the remaining work.";
  const { session, faux, manager, errors, chat } = await fixture(false, undefined, {
    "context-reconstructor": { trigger: { type: "context-tokens", value: 2000 }, summaryGuide, toolMode: true },
  });
  const requests: TranscriptContext[] = [];
  try {
    let index = "";
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(LONG_ANSWER); },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxToolCall("reconstruct", {}, { id: "inspect" }));
      },
      (context) => {
        requests.push(context);
        const result = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "inspect");
        assert.ok(result?.role === "toolResult");
        const hint = contentText(result.content);
        assert.match(hint, /#2 ASSISTANT \[\d+ tok\] "large evidence/);
        assert.match(hint, /#3 USER \[protected\]/);
        index = /^Index: (\S+)/m.exec(hint)?.[1] ?? "";
        assert.ok(index);
        return fauxAssistantMessage(fauxToolCall("reconstruct", {
          index, script: 'start #2\ntruncate #2 "short evidence"\nsummary>\nremaining work',
        }, { id: "apply" }));
      },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxToolCall("reconstruct", { index, script: "start #2\ndrop #2" }, { id: "reuse" }));
      },
      (context) => { requests.push(context); return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("next request");
    assert.equal(faux.getPendingResponseCount(), 0);
    const system = getCurrentSystemMessage(requests[0].messages)!;
    assert.ok(getSystemMessageText(system).includes(summaryGuide));
    assert.doesNotMatch(getSystemMessageText(system), /For longer summaries/);
    assert.deepEqual(system.toolsAdded?.map((tool) => tool.name), ["reconstruct"]);
    for (const request of requests.slice(1)) {
      assert.deepEqual(getCurrentSystemMessage(request.messages), system);
    }
    assert.doesNotMatch(userText(requests[0]), /Context threshold reached/);
    assert.match(userText(requests[1]), /Context threshold reached/);
    assert.doesNotMatch(userText(requests[2]), /Context threshold reached/);
    assert.doesNotMatch(userText(requests[1]), /Compaction Hint/);
    assert.equal(answerText(requests[3]), "short evidence");
    assert.match(userText(requests[3]), /\[Context summary\]\nremaining work/);
    const stale = requests[4].messages.find((m) => m.role === "toolResult" && m.toolCallId === "reuse");
    assert.ok(stale?.role === "toolResult");
    assert.match(contentText(stale.content), /index has expired/);
    assert.equal(manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE).length, 1);
    assert.ok(chat.some((card) => /Context threshold reached/.test(card)));
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
