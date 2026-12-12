/** Exercise automatic triggers, manual planning, and protected history through Pi. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentText, getCurrentSystemMessage, getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { readCheckpoint } from "../extensions/context-reconstructor/checkpoint.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

test("noMidRunTrigger waits for user input even when an extension starts another turn", async (t) => {
  const { session, manager, faux } = await fixture(t, true, { "context-reconstructor": { noMidRunTrigger: true } });
  faux.setResponses([
    fauxAssistantMessage(LONG_ANSWER),
    fauxAssistantMessage("Extension reply."),
    (context) => {
      assert.match(userText(context), /^#5 USER \[\d+ tok\] :Next question\.$/m);
      return fauxAssistantMessage("#2 start\n#2 drop");
    },
    fauxAssistantMessage("Done."),
  ]);
  await session.prompt("First question.");
  assert.equal(faux.state.callCount, 1);
  await session.sendCustomMessage({ customType: "event", content: "Update", display: false }, { triggerTurn: true });
  assert.equal(faux.state.callCount, 2);
  assert.equal(manager.getBranch().some(readCheckpoint), false);
  await session.prompt("Next question.");
  assert.ok(manager.getBranch().some(readCheckpoint));
});

test("the default trigger uses the model's reserveTokens setting", async (t) => {
  const { session, faux, manager } = await fixture(t, true, {
    compaction: {
      reserveTokens: 0,
      keepRecentTokens: 8192,
      modelOverrides: { "faux/editor": { reserveTokens: 6692, keepRecentTokens: 2 } },
    },
  });
  const older = "Old evidence. ".repeat(330);
  const newest = "Recent evidence. ".repeat(200);
  faux.setResponses([
    fauxAssistantMessage(older),
    (context) => {
      assert.doesNotMatch(userText(context), /Compaction Hint:/);
      return fauxAssistantMessage(newest);
    },
    (context) => {
      assert.match(userText(context), /^#4 ASSISTANT \[\d+ tok\] :Recent evidence/m);
      return fauxAssistantMessage("#4 start\n#4 drop");
    },
    (context) => {
      assert.equal(answerText(context), older);
      return fauxAssistantMessage("Continuing.");
    },
  ]);
  await session.prompt("First check.");
  await session.prompt("Second check.");
  await session.prompt("Continue.");
  assert.ok(manager.getBranch().some(readCheckpoint));
  assert.equal(faux.getPendingResponseCount(), 0);
});

for (const trigger of [
  { type: "context-threshold", value: 20 },
  { type: "context-tokens", value: 1500 },
  { type: "reserve-tokens", value: 6692 },
]) {
  test(`${trigger.type} can trigger reconstruction independently of Pi compaction`, async (t) => {
    const { session, faux, manager } = await fixture(t, false, {
      "context-reconstructor": { trigger, protectedMessages: ["USER"] },
    });
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      (context) => {
        const hint = context.messages.at(-1);
        assert.ok(hint?.role === "user");
        assert.match(contentText(hint.content), /^Compaction Hint:\n#1 USER \[protected\] :first request$/m);
        return fauxAssistantMessage('#2 start\n#2 truncate :evidence');
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("first request");
    assert.equal(faux.state.callCount, 1);
    await session.prompt("continue");
    assert.ok(manager.getBranch().some(readCheckpoint));
    assert.equal(answerText(outgoing), "evidence");
    assert.equal(userText(outgoing), "first request\ncontinue");
  });
}

for (const noMidRunTrigger of [undefined, false]) {
  test(noMidRunTrigger === false ? "opt out to reconstruct between tool turns" : "wait for the next user prompt by default", async (t) => {
    const { session, faux } = await fixture(t, true, {
      "context-reconstructor": { noMidRunTrigger },
    });
    const calls: string[] = [];
    const reply = (context: TranscriptContext) => {
      const text = userText(context);
      if (text.includes("Compaction Hint:")) {
        calls.push("plan");
        assert.ok(context.messages.some((message) => message.role === "toolResult"));
        assert.ok(context.messages.some((message) => message.role === "assistant" &&
          message.content.some((block) => block.type === "toolCall" && block.name === "lookup")));
        return fauxAssistantMessage("#2 start\n#2 drop");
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
    assert.deepEqual(calls, noMidRunTrigger === false ? ["plan", "answer"] : ["answer"]);
    await session.prompt("follow-up request");
    assert.deepEqual(calls, noMidRunTrigger === false ? ["plan", "answer", "follow-up"] : ["answer", "plan", "follow-up"]);
    assert.equal(faux.getPendingResponseCount(), 0);
  });
}

test("never disables automatic runs while manual prefix planning uses the custom guide at the end", async (t) => {
  const summaryGuide = "Write only the decisions and the next command.";
  const { session, faux } = await fixture(t, true, {
    "context-reconstructor": { trigger: { type: "never" }, summaryGuide },
  });
  let planner!: TranscriptContext;
  let outgoing!: TranscriptContext;
  faux.setResponses([
    fauxAssistantMessage(LONG_ANSWER),
    (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    (context) => {
      planner = context;
      return fauxAssistantMessage("#2 start\n#2 keep");
    },
  ]);
  await session.prompt("first request");
  await session.prompt("next request");
  assert.equal(answerText(outgoing), LONG_ANSWER);
  await session.prompt("/reconstruct");
  const system = getSystemMessageText(getCurrentSystemMessage(planner.messages)!);
  assert.equal(system, getSystemMessageText(getCurrentSystemMessage(outgoing.messages)!));
  const hint = planner.messages.at(-1);
  assert.ok(hint?.role === "user");
  assert.ok(contentText(hint.content).includes(summaryGuide));
  assert.doesNotMatch(contentText(hint.content), /For longer summaries/);
  assert.equal(session.extensionRunner.getToolDefinition("reconstruct"), undefined);
});

test("manual reconstruction protects configured roles and both entries for the named tool", async (t) => {
  const { session, faux, chat, manager, renderEntry } = await fixture(t, false, {
    "context-reconstructor": { protectedMessages: ["USER", "ASSISTANT", "SUMMARY", "TOOL:lookup"] },
  });
  let outgoing!: TranscriptContext;
  let hint = "";
  faux.setResponses([
    fauxAssistantMessage([
      fauxThinking(LONG_ANSWER),
      fauxThinking("temporary reasoning"),
      fauxToolCall("lookup", {}, { id: "lookup" }),
      fauxToolCall("lookup_other", {}, { id: "other" }),
    ]),
    fauxAssistantMessage("Keep the answer."),
    fauxAssistantMessage("#2 start\n#2 drop\nsummary>\nKeep the summary."),
    (context) => {
      hint = userText(context);
      return fauxAssistantMessage("#1 start\n#1~8 drop");
    },
    (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
  ]);
  await session.prompt("Keep the request.");
  await session.prompt("/reconstruct");
  assert.match(renderEntry(manager.getLeafEntry()!, true, 2048) ?? "",
    /1 entry dropped, 0 entries truncated; 8 entries kept, 1 summary written; -\d+ tokens, [\d.]+% compressed/);
  await session.prompt("/reconstruct");
  assert.match(chat.at(-1) ?? "", /Context reconstructed: 3 entries dropped, 0 entries truncated; 6 entries kept, 0 summaries written/);
  await session.prompt("Continue.");
  assert.equal(userText(outgoing),
    'Keep the request.\n<context_message role="summary">\nKeep the summary.\n</context_message>\nContinue.');
  assert.equal(answerText(outgoing), "Keep the answer.");
  const history = outgoing.messages.flatMap((message) => message.role === "assistant"
    ? message.content.filter((block) => block.type === "toolCall")
    : []);
  assert.deepEqual(history.map((call) => call.name), ["lookup"]);
  const results = outgoing.messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(results.map((message) => message.toolName), ["lookup"]);
  const lines = hint.split("\n");
  for (const row of [
    "#1 USER [protected] :Keep the request.",
    "#3 TOOLCALL [protected] :lookup {}",
    `#5 TOOLRESULT [protected] :${contentText(results[0].content)}`,
    "#7 ASSISTANT [protected] :Keep the answer.",
    "#8 SUMMARY [protected] :Keep the summary.",
  ]) {
    assert.ok(lines.includes(row), hint);
  }
});

for (const { selectors, protectedRows, keptText, keptTools } of [
  {
    selectors: ["ASSISTANT:mid", "THINK", "TOOL"],
    protectedRows: ["#2 THINK", "#3 ASSISTANT", "#4 TOOLCALL", "#5 TOOLCALL", "#6 TOOLRESULT", "#7 TOOLRESULT", "#10 ASSISTANT"],
    keptText: "Checking.\nCut off.",
    keptTools: ["lookup", "lookup_other"],
  },
  {
    selectors: ["ASSISTANT:end"],
    protectedRows: ["#8 ASSISTANT"],
    keptText: "Done.",
    keptTools: [],
  },
]) {
  test(`${selectors.join(", ")} protect only their matching entries in preview and reconstruction`, async (t) => {
    const { session, faux } = await fixture(t, false, {
      "context-reconstructor": { protectedMessages: selectors },
    });
    let preview = "";
    let planning = "";
    let outgoing!: TranscriptContext;
    session.extensionRunner.getUIContext().notify = (message) => { preview = message; };
    faux.setResponses([
      fauxAssistantMessage([
        fauxThinking("Reasoning."), fauxText("Checking."),
        fauxToolCall("lookup", {}, { id: "lookup" }), fauxToolCall("lookup_other", {}, { id: "other" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
      fauxAssistantMessage("Cut off.", { stopReason: "length" }),
      (context) => {
        planning = userText(context);
        return fauxAssistantMessage("#2 start\ndrop_all_think 0\n#3~10 drop");
      },
      (context) => { outgoing = context; return fauxAssistantMessage("Continuing."); },
    ]);
    await session.prompt("Check both tools.");
    await session.prompt("Elaborate.");
    await session.prompt("/reconstruct-ctx");
    assert.deepEqual(preview.match(/^#\d+ [A-Z]+(?= \[protected\])/gm), protectedRows);
    await session.prompt("/reconstruct");
    assert.ok(planning.endsWith(`\nCompaction Hint:\n${preview}`));
    await session.prompt("Continue.");
    assert.equal(answerText(outgoing), keptText);
    assert.deepEqual(outgoing.messages.flatMap((message) => message.role === "toolResult" ? [message.toolName] : []), keptTools);
    assert.equal(outgoing.messages.some((message) => message.role === "assistant" &&
      message.content.some((block) => block.type === "thinking")), selectors.includes("THINK"));
  });
}
