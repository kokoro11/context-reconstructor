/** Exercise settings.json triggers and the model-driven reconstruction tool through Pi. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentText, getCurrentSystemMessage, getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

const COMPACTION_START = "This is not a user message! You should reconstruct now.\nCompaction Hint:\n#0 SYSTEM [protected]";

test("the default trigger uses the model's reserve and recent-token settings", async () => {
  const { session, faux, manager, errors } = await fixture(true, undefined, {
    compaction: {
      reserveTokens: 0,
      keepRecentTokens: 8192,
      modelOverrides: { "faux/editor": { reserveTokens: 6692, keepRecentTokens: 2 } },
    },
  });
  try {
    const older = "Old evidence. ".repeat(330);
    const newest = "Recent evidence. ".repeat(200);
    faux.setResponses([
      fauxAssistantMessage(older),
      (context) => {
        assert.doesNotMatch(userText(context), /Compaction Hint:/);
        return fauxAssistantMessage(newest);
      },
      (context) => {
        assert.match(userText(context), /^#2 ASSISTANT \[\d+ tok\] "Old evidence/m);
        assert.match(userText(context), /^#4 ASSISTANT \[protected\] "Recent evidence/m);
        return fauxAssistantMessage("start #2\ndrop #2");
      },
      (context) => {
        assert.equal(answerText(context), newest);
        return fauxAssistantMessage("Continuing.");
      },
    ]);
    await session.prompt("First check.");
    await session.prompt("Second check.");
    assert.ok(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE));
    await session.prompt("Continue.");
    assert.equal(faux.getPendingResponseCount(), 0);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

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
          return fauxAssistantMessage(fauxToolCall("reconstruct", { input: 'start #2\ntruncate #2 "evidence"' }));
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
    assert.doesNotMatch(userText(requests[1]), /Compaction Hint:/);
    assert.equal(chat.some((card) => /Asking the model for an edit plan/.test(card)), false);
    await session.prompt("follow-up request");
    assert.ok(userText(requests[2]).includes(COMPACTION_START));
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
  const { session, faux, chat, manager, errors, renderEntry } = await fixture(false, undefined, {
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
          input: "start #1\ndrop #1~8",
        }));
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("Keep the request.");
    await session.prompt("/reconstruct");
    assert.match(renderEntry(manager.getLeafEntry()!, true, 2048) ?? "",
      /0 entries dropped, 0 entries truncated; 8 entries kept, 1 summary written; \+\d+ tokens, -[\d.]+% compressed/);
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /Context reconstructed: 3 entries dropped, 0 entries truncated; 6 entries kept, 0 summaries written/);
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

test("manual tool-mode reconstruction shows the hint without starting an assistant turn", async () => {
  const { session, faux, manager, errors, renderEntry } = await fixture(false, undefined, {
    "context-reconstructor": {
      trigger: { type: "context-tokens", value: 2000 }, noMidRunTrigger: false, toolMode: true,
    },
  });
  const requests: TranscriptContext[] = [];
  try {
    let planningLevel: string | undefined = "not requested";
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(LONG_ANSWER); },
      (context, options) => {
        requests.push(context);
        planningLevel = options?.reasoning;
        assert.equal(options?.cacheRetention, "none");
        assert.notEqual(options?.sessionId, manager.getSessionId());
        return fauxAssistantMessage(fauxToolCall("reconstruct", {
          input: 'start #2\ntruncate #2 "Keep the decisions."',
        }, { id: "apply-manual" }));
      },
      (context) => { requests.push(context); return fauxAssistantMessage("Continuing."); },
    ]);
    session.setThinkingLevel("high");
    await session.prompt("Initial request.");
    session.setThinkingLevel("off");
    const before = manager.buildSessionProjection().messages;
    await session.prompt("/reconstruct keep the decisions");
    await session.waitForIdle();

    assert.equal(planningLevel, undefined);
    assert.deepEqual(manager.buildSessionProjection().messages, before);
    assert.equal(requests.length, 2);
    assert.equal(faux.getPendingResponseCount(), 1);
    assert.equal(answerText(requests[1]), LONG_ANSWER);
    assert.deepEqual(getCurrentSystemMessage(requests[1].messages), getCurrentSystemMessage(requests[0].messages));
    const reminder = requests[1].messages.at(-1);
    assert.ok(reminder?.role === "user");
    const hint = contentText(reminder.content);
    assert.ok(hint.startsWith(COMPACTION_START), hint);
    assert.match(hint, /^#1 USER \[\d+ tok\] "Initial request\."$/m);
    assert.match(hint, /^#2 ASSISTANT .*"large evidence/m);
    assert.match(hint, /keep the decisions/);
    assert.doesNotMatch(hint, /#3 CUSTOM/);
    const card = manager.getBranch().map((entry) => renderEntry(entry, true, 2048))
      .find((text) => text?.includes(COMPACTION_START));
    assert.ok(card);
    assert.doesNotMatch(card, /\[SYSTEM\]|\[TOOLS\]/);
    assert.ok(card.endsWith(hint));
    await session.prompt("Continue.");
    assert.equal(answerText(requests[2]), "Keep the decisions.");
    assert.equal(userText(requests[2]), "Initial request.\nContinue.");
    assert.deepEqual(getCurrentSystemMessage(requests[2].messages), getCurrentSystemMessage(requests[0].messages));
    assert.equal(faux.getPendingResponseCount(), 0);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("tool mode resumes the active run after reconstructing between tool turns", async () => {
  const { session, faux, errors } = await fixture(false, undefined, {
    "context-reconstructor": {
      trigger: { type: "context-tokens", value: 2000 }, noMidRunTrigger: false, toolMode: true,
    },
  });
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxThinking(LONG_ANSWER), fauxToolCall("lookup", {}, { id: "lookup" })]),
      (context) => {
        const hint = contentText(context.messages.at(-1)!.content);
        assert.ok(hint.startsWith(COMPACTION_START));
        assert.match(hint, /^#2 THINK /m);
        assert.ok(context.messages.some((message) => message.role === "toolResult" && message.toolCallId === "lookup"));
        return fauxAssistantMessage(fauxToolCall("reconstruct", { input: "start #2\ndrop #2" }, { id: "reconstructed" }));
      },
      (context) => {
        assert.equal(userText(context), "Look it up.");
        assert.ok(context.messages.some((message) =>
          message.role === "toolResult" && message.toolCallId === "reconstructed" && !message.isError));
        assert.ok(!context.messages.some((message) =>
          message.role === "assistant" && message.content.some((block) => block.type === "thinking")));
        return fauxAssistantMessage("Finished the lookup.");
      },
    ]);
    await session.prompt("Look it up.");
    assert.equal(faux.getPendingResponseCount(), 0);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("tool mode reports progress and outcomes without tool previews or changes to system or tools", async () => {
  const summaryGuide = "Write only the remaining work.";
  const { session, faux, manager, errors, chat } = await fixture(false, undefined, {
    "context-reconstructor": {
      trigger: { type: "context-tokens", value: 2000 }, summaryGuide, toolMode: true, protectedMessages: ["USER"],
    },
  });
  const requests: TranscriptContext[] = [];
  try {
    initTheme("dark", false);
    const preview = new ToolExecutionComponent("reconstruct", "apply", { input: "start #2" }, undefined,
      session.extensionRunner.getToolDefinition("reconstruct"), new TuiMainScreen(new ProcessTerminal()), manager.getCwd());
    assert.deepEqual(preview.render(80), []);
    preview.updateResult({ content: [{ type: "text", text: "Context reconstructed." }], isError: false });
    preview.setExpanded(true);
    assert.deepEqual(preview.render(80), []);

    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(LONG_ANSWER); },
      (context) => {
        requests.push(context);
        const hint = contentText(context.messages.at(-1)!.content);
        assert.ok(hint.startsWith(COMPACTION_START), hint);
        assert.match(hint, /^#1 USER \[protected\] "initial request"$/m);
        assert.match(hint, /#2 ASSISTANT \[\d+ tok\] "large evidence/);
        assert.match(hint, /^#3 USER \[protected\] "next request"$/m);
        return fauxAssistantMessage(fauxToolCall("reconstruct", {
          input: 'start #0\ndrop #1~3\ntruncate #2 "misapplied evidence"\nsummary>\nUnapplied summary.',
        }, { id: "invalid" }));
      },
      (context) => {
        requests.push(context);
        const invalid = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "invalid");
        assert.ok(invalid?.role === "toolResult");
        assert.equal(invalid.isError, true);
        assert.match(contentText(invalid.content), /Line 3: truncate #2 overlaps line 2 \(drop #1~3\) at #2\./);
        assert.equal(answerText(context), LONG_ANSWER);
        assert.doesNotMatch(userText(context), /Unapplied summary\./);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return fauxAssistantMessage([
          fauxToolCall("reconstruct", {
            input: 'start #0\ntruncate #2 "short evidence"\ndrop #999\nsummary>\nremaining work',
          }, { id: "apply" }),
          fauxToolCall("lookup", {}, { id: "same-batch" }),
        ]);
      },
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxToolCall("reconstruct", { input: "start #2\ndrop #2" }, { id: "reuse" }));
      },
      (context) => { requests.push(context); return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("next request");
    assert.equal(faux.getPendingResponseCount(), 0);
    const system = getCurrentSystemMessage(requests[0].messages)!;
    const prompt = getSystemMessageText(system);
    assert.match(prompt, /<reconstruct>\nThis section is the manual for the reconstruct tool\./);
    assert.doesNotMatch(prompt, /<context-reconstructor>|For longer summaries/);
    assert.ok(prompt.includes(summaryGuide));
    assert.deepEqual(system.toolsAdded?.map((tool) => tool.name), ["reconstruct"]);
    assert.equal(system.toolsAdded?.[0].constrainedSampling && system.toolsAdded[0].constrainedSampling.type, "grammar");
    for (const request of requests.slice(1)) {
      assert.deepEqual(getCurrentSystemMessage(request.messages), system);
    }
    assert.doesNotMatch(userText(requests[0]), /Compaction Hint:/);
    assert.ok(userText(requests[1]).includes(COMPACTION_START));
    assert.doesNotMatch(userText(requests[2]), /Compaction Hint:/);
    assert.equal(answerText(requests[3]), "short evidence");
    assert.match(userText(requests[3]), /initial request/);
    assert.match(userText(requests[3]), /<context_summary_message role="summary">\nremaining work\n<\/context_summary_message>/);
    const followUp = requests[3].messages;
    const call = followUp.findIndex((m) =>
      m.role === "assistant" && m.content.some((block) => block.type === "toolCall" && block.id === "apply"));
    assert.ok(call >= 0);
    const [applied, other, summary] = followUp.slice(call + 1);
    assert.ok(applied?.role === "toolResult");
    assert.equal(applied.toolCallId, "apply");
    assert.equal(applied.isError, false);
    assert.match(contentText(applied.content), /Context partially reconstructed\..*Line 3: skipped drop #999: the target is outside the index \(#0~3\)\./s);
    assert.ok(other?.role === "toolResult");
    assert.equal(other.toolCallId, "same-batch");
    assert.ok(summary?.role === "user");
    assert.match(contentText(summary.content), /remaining work/);
    const stale = requests[4].messages.find((m) => m.role === "toolResult" && m.toolCallId === "reuse");
    assert.ok(stale?.role === "toolResult");
    assert.match(contentText(stale.content), /No active compaction hint/);
    assert.equal(manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE).length, 1);
    assert.ok(chat.some((card) => /Context threshold reached/.test(card)));
    assert.ok(chat.some((card) => /Attempt 1\/3 rejected: Line 3: truncate #2 overlaps line 2/.test(card)));
    assert.ok(chat.some((card) => /Context partially reconstructed: 0 entries dropped, 1 entry truncated; 3 entries kept, 1 summary/.test(card)));
    assert.ok(chat.some((card) => /Reconstruction failed: No active compaction hint/.test(card)));
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("the model can request a compaction hint and submit a raw script below the threshold", async () => {
  const { session, faux, errors, chat } = await fixture(false, undefined, {
    "context-reconstructor": { toolMode: true, trigger: { type: "never" } },
  });
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      (context) => {
        assert.doesNotMatch(userText(context), /Compaction Hint:/);
        return fauxAssistantMessage(fauxToolCall("reconstruct", { input: "index" }, { id: "inspect" }));
      },
      (context) => {
        const result = context.messages.find((message) => message.role === "toolResult" && message.toolCallId === "inspect");
        assert.ok(result?.role === "toolResult");
        assert.match(contentText(result.content), /^Compaction Hint:\n#0 SYSTEM \[protected\]/);
        assert.match(contentText(result.content), /^#2 ASSISTANT .*"large evidence/m);
        return fauxAssistantMessage(fauxToolCall("reconstruct", {
          input: 'start #2\ntruncate #2 "Short evidence."',
        }));
      },
      (context) => { outgoing = context; return fauxAssistantMessage("Continued."); },
    ]);
    await session.prompt("Initial request.");
    await session.prompt("Continue.");
    assert.equal(faux.getPendingResponseCount(), 0);
    assert.equal(answerText(outgoing), "Short evidence.");
    assert.ok(chat.some((card) => /Asking the model for an edit plan/.test(card)));
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
