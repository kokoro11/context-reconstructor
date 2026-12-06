/** Exercise settings.json triggers and the model-driven reconstruction tool through Pi. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentText, getCurrentSystemMessage, getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

for (const trigger of [
  { type: "context-threshold", value: 20 },
  { type: "context-tokens", value: 1500 },
  { type: "reserve-tokens", value: 6692 },
]) {
  test(`${trigger.type} can trigger reconstruction independently of Pi compaction`, async () => {
    const { session, faux, manager, errors } = await fixture(false, undefined, {
      "context-reconstructor": { trigger, protectedMessages: ["USER"] },
    });
    try {
      let outgoing!: TranscriptContext;
      faux.setResponses([
        fauxAssistantMessage(LONG_ANSWER),
        (context) => {
          assert.ok(userText(context).startsWith(
            "This is not a user message! You should reconstruct now.\nCompaction Hint:\n",
          ));
          assert.match(userText(context), /^#1 USER \[protected\] "first request"$/m);
          return fauxAssistantMessage(fauxToolCall("reconstruct", { input: 'start #1\ndrop #1\ntruncate #2 "evidence"' }));
        },
        (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
      ]);
      await session.prompt("first request");
      assert.ok(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE));
      await session.prompt("continue");
      assert.equal(answerText(outgoing), "evidence");
      assert.equal(userText(outgoing), "first request\ncontinue");
      assert.deepEqual(errors, []);
    } finally {
      session.dispose();
    }
  });
}

for (const noMidRunTrigger of [undefined, false]) {
  test(noMidRunTrigger === false ? "opt out to reconstruct between tool turns" : "wait for the full assistant run by default", async () => {
    const { session, faux, errors } = await fixture(true, undefined, {
      "context-reconstructor": { noMidRunTrigger },
    });
    const calls: string[] = [];
    try {
      const reply = (context: TranscriptContext) => {
        const text = userText(context);
        if (text.includes("Compaction Hint:")) {
          calls.push("plan");
          return fauxAssistantMessage(fauxToolCall("reconstruct", { input: "start #2\ndrop #2" }));
        }
        assert.ok(context.messages.some((message) => message.role === "toolResult"));
        const followUp = text.includes("follow-up request");
        calls.push(followUp ? "follow-up" : "answer");
        const hasThinking = context.messages.some((message) =>
          message.role === "assistant" && message.content.some((block) => block.type === "thinking"));
        assert.equal(hasThinking, !followUp && noMidRunTrigger !== false);
        return fauxAssistantMessage("Finished.");
      };
      faux.setResponses([
        fauxAssistantMessage([fauxThinking(LONG_ANSWER), fauxToolCall("lookup", {}, { id: "lookup" })]),
        reply, reply, reply,
      ]);
      await session.prompt("look it up");
      assert.deepEqual(calls, noMidRunTrigger === false ? ["plan", "answer"] : ["answer", "plan"]);
      await session.prompt("follow-up request");
      assert.equal(calls.at(-1), "follow-up");
      assert.equal(faux.getPendingResponseCount(), 0);
      assert.deepEqual(errors, []);
    } finally {
      session.dispose();
    }
  });
}

test("tool mode waits until the next user request to send a threshold reminder", async () => {
  const { session, faux, errors, chat } = await fixture(false, undefined, {
    "context-reconstructor": { toolMode: true, trigger: { type: "context-tokens", value: 2000 } },
  });
  try {
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      (context) => {
        requests.push(context);
        return fauxAssistantMessage([fauxThinking(LONG_ANSWER), fauxToolCall("lookup", {}, { id: "lookup" })]);
      },
      (context) => { requests.push(context); return fauxAssistantMessage("Finished."); },
      (context) => { requests.push(context); return fauxAssistantMessage("Ready."); },
    ]);
    await session.prompt("look it up");
    assert.equal(requests.length, 2);
    assert.ok(requests[1].messages.some((m) => m.role === "toolResult"));
    assert.doesNotMatch(userText(requests[1]), /Context threshold reached/);
    assert.equal(chat.some((card) => /Context threshold reached/.test(card)), false);
    await session.prompt("follow-up request");
    assert.match(userText(requests[2]), /Context threshold reached/);
    assert.equal(faux.getPendingResponseCount(), 0);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("never disables automatic runs while manual planning uses the custom guide and freeform tool", async () => {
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
        return fauxAssistantMessage(fauxToolCall("reconstruct", { input: "start #2\nkeep #2" }));
      },
    ]);
    await session.prompt("first request");
    await session.prompt("next request");
    assert.equal(answerText(outgoing), LONG_ANSWER);
    await session.prompt("/reconstruct");
    const system = getSystemMessageText(getCurrentSystemMessage(planner.messages)!);
    assert.ok(system.includes(summaryGuide));
    assert.doesNotMatch(system, /For longer summaries/);
    const provider = openaiProvider();
    const [model] = provider.getModels();
    let payload: { tools?: { type: string; name: string }[] } | undefined;
    await provider.stream({ ...model, compat: { ...model.compat, supportsOpenAIGrammarTools: true } }, planner, {
      apiKey: "test-key",
      onPayload(request) {
        payload = request as typeof payload;
        throw new Error("Stop before sending the test request");
      },
    }).result();
    assert.equal(payload?.tools?.find((tool) => tool.name === "reconstruct")?.type, "custom");
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("manual reconstruction protects configured roles and both entries for the named tool", async () => {
  const { session, faux, chat, errors } = await fixture(false, undefined, {
    "context-reconstructor": { protectedMessages: ["USER", "ASSISTANT", "SUMMARY", "TOOL:lookup"] },
  });
  try {
    let outgoing!: TranscriptContext;
    let hint = "";
    faux.setResponses([
      fauxAssistantMessage([
        fauxThinking("temporary reasoning"),
        fauxToolCall("lookup", {}, { id: "lookup" }),
        fauxToolCall("lookup_other", {}, { id: "other" }),
      ]),
      fauxAssistantMessage("Keep the answer."),
      fauxAssistantMessage(fauxToolCall("reconstruct", { input: "start #0\nsummary>\nKeep the summary." })),
      (context) => {
        hint = userText(context);
        return fauxAssistantMessage(fauxToolCall("reconstruct", {
          input: "start #1\ndrop #1~2\ndrop #3\ndrop #4\ntruncate #5 0\ndrop #6\ndrop #7~8",
        }));
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("Keep the request.");
    await session.prompt("/reconstruct");
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /Context partially reconstructed/);
    await session.prompt("Continue.");
    assert.equal(userText(outgoing),
      'Keep the request.\n<context_summary_message role="summary">\nKeep the summary.\n</context_summary_message>\nContinue.');
    assert.equal(answerText(outgoing), "Keep the answer.");
    const history = outgoing.messages.flatMap((message) => message.role === "assistant"
      ? message.content.filter((block) => block.type === "toolCall")
      : []);
    assert.deepEqual(history.map((call) => call.name), ["lookup"]);
    const results = outgoing.messages.filter((message) => message.role === "toolResult");
    assert.deepEqual(results.map((message) => message.toolName), ["lookup"]);
    const lines = hint.split("\n");
    for (const row of [
      "#0 SYSTEM [protected]",
      '#1 USER [protected] "Keep the request."',
      '#3 TOOLCALL [protected] "lookup {}"',
      `#5 TOOLRESULT [protected] ${JSON.stringify(contentText(results[0].content))}`,
      '#7 ASSISTANT [protected] "Keep the answer."',
      '#8 SUMMARY [protected] "Keep the summary."',
    ]) {
      assert.ok(lines.includes(row), hint);
    }
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("manual reconstruction in tool mode shows and sends only a reminder in the current conversation", async () => {
  const { session, faux, manager, errors, renderEntry } = await fixture(false, undefined, {
    "context-reconstructor": {
      trigger: { type: "context-tokens", value: 2000 }, noMidRunTrigger: false, toolMode: true,
    },
  });
  const requests: TranscriptContext[] = [];
  try {
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(LONG_ANSWER); },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxToolCall("reconstruct", { input: "index" }, { id: "manual-index" }));
      },
      (context) => { requests.push(context); return fauxAssistantMessage("Context reviewed."); },
    ]);
    await session.prompt("Initial request.");
    await session.prompt("/reconstruct keep the decisions");
    await session.waitForIdle();

    assert.equal(faux.getPendingResponseCount(), 0);
    assert.equal(answerText(requests[1]), LONG_ANSWER);
    assert.deepEqual(getCurrentSystemMessage(requests[1].messages), getCurrentSystemMessage(requests[0].messages));
    assert.doesNotMatch(userText(requests[1]), /Compaction Hint:|Context threshold reached/);
    assert.doesNotMatch(userText(requests[2]), /Context threshold reached/);
    const reminder = requests[1].messages.at(-1);
    assert.ok(reminder?.role === "user");
    assert.match(contentText(reminder.content), /reconstruct tool/);
    assert.match(contentText(reminder.content), /keep the decisions/);
    const entry = manager.getBranch().find((item) => item.type === "custom_message" && item.display);
    assert.ok(entry);
    const card = renderEntry(entry, true, 2048);
    assert.ok(card);
    assert.doesNotMatch(card, /\[SYSTEM\]|\[TOOLS\]/);
    assert.ok(card.endsWith(contentText(reminder.content)));
    const result = requests[2].messages.find((message) => message.role === "toolResult" && message.toolCallId === "manual-index");
    assert.ok(result?.role === "toolResult");
    assert.equal(result.isError, false);
    assert.match(contentText(result.content), /^#2 ASSISTANT .*"large evidence/m);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("tool mode keeps the system and tools stable across a threshold and a model-driven edit", async () => {
  const summaryGuide = "Write only the remaining work.";
  const { session, faux, manager, errors, chat } = await fixture(false, undefined, {
    "context-reconstructor": {
      trigger: { type: "context-tokens", value: 2000 }, summaryGuide, toolMode: true, protectedMessages: ["USER"],
    },
  });
  const requests: TranscriptContext[] = [];
  try {
    let header = "";
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(LONG_ANSWER); },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxToolCall("reconstruct", { input: "index" }, { id: "inspect" }));
      },
      (context) => {
        requests.push(context);
        const result = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "inspect");
        assert.ok(result?.role === "toolResult");
        const hint = contentText(result.content);
        assert.match(hint, /^#1 USER \[protected\] "initial request"$/m);
        assert.match(hint, /#2 ASSISTANT \[\d+ tok\] "large evidence/);
        assert.match(hint, /^#3 USER \[protected\] "next request"$/m);
        header = hint.split("\n", 1)[0];
        assert.match(header, /^index \S+$/);
        return fauxAssistantMessage(fauxToolCall("reconstruct", {
          input: `${header}\nstart #0\ndrop #0 1\ntruncate #2 "misapplied evidence"`,
        }, { id: "invalid" }));
      },
      (context) => {
        requests.push(context);
        const invalid = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "invalid");
        assert.ok(invalid?.role === "toolResult");
        assert.equal(invalid.isError, true);
        assert.match(contentText(invalid.content), /line 2.*drop/i);
        assert.equal(answerText(context), LONG_ANSWER);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return fauxAssistantMessage(fauxToolCall("reconstruct", {
          input: `${header}\nstart #0\ndrop #0\ndrop #1\ntruncate #2 "short evidence"\ndrop #999\nsummary>\nremaining work`,
        }, { id: "apply" }));
      },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxToolCall("reconstruct", { input: `${header}\nstart #2\ndrop #2` }, { id: "reuse" }));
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
    assert.equal(system.toolsAdded?.[0].constrainedSampling && system.toolsAdded[0].constrainedSampling.type, "grammar");
    for (const request of requests.slice(1)) {
      assert.deepEqual(getCurrentSystemMessage(request.messages), system);
    }
    assert.doesNotMatch(userText(requests[0]), /Context threshold reached/);
    assert.match(userText(requests[1]), /Context threshold reached/);
    assert.doesNotMatch(userText(requests[2]), /Context threshold reached/);
    assert.doesNotMatch(userText(requests[1]), /Compaction Hint/);
    assert.equal(answerText(requests[4]), "short evidence");
    assert.match(userText(requests[4]), /initial request/);
    assert.match(userText(requests[4]), /<context_summary_message role="summary">\nremaining work\n<\/context_summary_message>/);
    const applied = requests[4].messages.find((m) => m.role === "toolResult" && m.toolCallId === "apply");
    assert.ok(applied?.role === "toolResult");
    assert.equal(applied.isError, false);
    assert.match(contentText(applied.content), /Context partially reconstructed.*Skipped invalid targets/s);
    const stale = requests[5].messages.find((m) => m.role === "toolResult" && m.toolCallId === "reuse");
    assert.ok(stale?.role === "toolResult");
    assert.match(contentText(stale.content), /index has expired/);
    assert.equal(manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE).length, 1);
    assert.ok(chat.some((card) => /Context threshold reached/.test(card)));
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
