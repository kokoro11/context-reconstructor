/** Exercise reconstruction through Pi's real request hooks with a scripted model. */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { contentText, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { readRecord, RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

function plan(script: string) {
  return fauxAssistantMessage(script);
}

function hintText(context: TranscriptContext): string {
  const hint = context.messages.at(-1);
  assert.ok(hint?.role === "user");
  return contentText(hint.content);
}

function assertRequestCard(card: string | undefined, context: TranscriptContext) {
  assert.ok(card);
  const count = context.messages.slice(0, -1).filter((message) => message.role !== "system").length;
  assert.equal(card.slice(card.indexOf("\n") + 1).trimStart(),
    `[CONVERSATION PREFIX]\nPi's system instructions and tool definitions, followed by ${count} messages from the current conversation.\n\n[USER]\n${hintText(context)}`);
}

test("automatic reconstruction replaces a rejected draft before sending the edited history", async () => {
  const { session, faux, manager, errors, chat, renderEntry } = await fixture(true);
  try {
    session.setThinkingLevel("medium");
    const requests: TranscriptContext[] = [];
    const planningLevels: (string | undefined)[] = [];
    const longAnswer = "large evidence " + "🦉".repeat(3500);
    let sessionTokens: number | null | undefined;
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(longAnswer); },
      (context, options) => {
        requests.push(context);
        planningLevels.push(options?.reasoning);
        sessionTokens = session.getContextUsage()?.tokens;
        assertRequestCard(renderEntry(manager.getLeafEntry()!, true, 2048), context);
        return plan('#2 start\n#2 truncate :discarded evidence\nsummary>\n<<<fail_current_reconstruct>>>');
      },
      (context, options) => {
        requests.push(context);
        planningLevels.push(options?.reasoning);
        assertRequestCard(renderEntry(manager.getLeafEntry()!, true, 2048), context);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return plan('#2 start\n#2 truncate :short evidence\nsummary>\nimportant fact');
      },
      (context) => { requests.push(context); return fauxAssistantMessage("finished"); },
    ]);
    await session.prompt("original request");
    await session.prompt("new prompt");
    assert.deepEqual(planningLevels, ["medium", "medium"]);
    assert.equal(faux.getPendingResponseCount(), 0);
    const hint = hintText(requests[1]);
    assert.doesNotMatch(hint, /^#0 SYSTEM/m);
    assert.match(hint, /^#1 USER \[\d+ tok\] :original request$/m);
    const preview = /^#2 ASSISTANT \[\d+ tok\] :(.*)$/m.exec(hint)?.[1];
    assert.ok(preview);
    assert.equal(preview, "large evidence " + "🦉".repeat(28) + "...");
    assert.deepEqual(requests[1].messages[0].role, "system");
    const rewrite = hintText(requests[2]);
    assert.ok(rewrite.startsWith(hint));
    assert.match(rewrite, /Previous edit plan:\n#2 start\n#2 truncate :discarded evidence/);
    assert.match(rewrite, /Previous attempt rejected: The model flagged this edit plan for rejection\.$/);
    assert.deepEqual(requests[2].messages.slice(0, -1), requests[1].messages.slice(0, -1));
    assert.deepEqual(requests[3].messages.slice(0, 2), requests[0].messages.slice(0, 2));
    assert.equal(answerText(requests[3]), "short evidence");
    assert.equal(userText(requests[3]),
      'original request\n<context_message role="summary">\nimportant fact\n</context_message>\nnew prompt');
    assert.equal(requests[3].messages.some((m) => m.role === "assistant" && m.stopReason === "toolUse"), false);
    assert.equal(manager.getBranch().some((entry) => entry.type === "compaction"), false);
    assert.ok(chat.some((line) => /asking for a new plan/i.test(line)));
    assert.match(chat.at(-1) ?? "", /\[reconstruct\].*0 entries dropped, 1 entry truncated; 2 entries kept, 1 summary written/);
    const acceptedUsage = manager.getBranch().findLast((entry) => entry.type === "usage" && entry.kind === RECORD_TYPE);
    assert.ok(acceptedUsage?.type === "usage" && sessionTokens);
    assert.ok(chat.at(-1)?.includes(`(CH${(100 * acceptedUsage.usage.cacheRead / sessionTokens).toFixed(1)}%)`));
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("an automatic request rejects a larger edit and sends the accepted checkpoint's history", async () => {
  const { session, faux, manager, chat } = await fixture(true, undefined, {
    "context-reconstructor": { noMidRunTrigger: false },
  });
  try {
    let outgoing!: TranscriptContext;
    let following!: TranscriptContext;
    let tokensBefore: number | null | undefined;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      () => {
        tokensBefore = session.getContextUsage()?.tokens;
        return plan("#2 start\nsummary>\n" + "Additional detail. ".repeat(40));
      },
      (context) => {
        assert.match(hintText(context), /The edit plan would not reduce the context size\./);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return plan("#2 start\n#2 drop\nsummary>\nKeep the evidence.");
      },
      (context) => { outgoing = context; return fauxAssistantMessage("Continued."); },
      (context) => { following = context; return fauxAssistantMessage("Finished."); },
    ]);
    await session.prompt("Initial request.");
    await session.prompt("Continue.");
    const checkpoint = manager.getBranch().find((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE);
    assert.ok(checkpoint?.type === "custom");
    const stats = readRecord(checkpoint.data)?.stats;
    assert.ok(stats);
    assert.equal(stats.tokensBefore, tokensBefore);
    assert.equal(stats.tokensAfter, outgoing.messages.reduce((total, message) => total + estimateTokens(message), 0));
    assert.equal(answerText(outgoing), "");
    const summary = outgoing.messages.at(-1);
    assert.ok(summary?.role === "user");
    assert.match(contentText(summary.content), /Keep the evidence\./);
    assert.equal(summary.timestamp, Date.parse(checkpoint.timestamp));
    await session.prompt("Follow up.");
    assert.deepEqual(following.messages[outgoing.messages.length - 1], summary);
    assert.equal(faux.getPendingResponseCount(), 0, chat.at(-1));
  } finally {
    session.dispose();
  }
});

test("a request after a saved reconstruction can reuse the edited history without building the branch view", async () => {
  const { session, faux, manager, errors } = await fixture(false);
  try {
    faux.setResponses([fauxAssistantMessage(LONG_ANSWER), plan("#2 start\n#2 truncate :Short evidence.")]);
    await session.prompt("Initial question.");
    await session.prompt("/reconstruct");
    manager.appendMessage({ role: "user", content: "Continue.", timestamp: Date.now() });
    const incoming = manager.buildSessionProjection().messages;
    const buildProjection = manager.buildSessionProjection;
    manager.buildSessionProjection = () => { throw new Error("The cached request should not need a branch view"); };
    try {
      const outgoing = await session.extensionRunner.emitContext(incoming);
      const answer = outgoing.find((message) => message.role === "assistant");
      assert.deepEqual(answer?.content, [fauxText("Short evidence.")]);
      assert.equal(await session.extensionRunner.emitContext(incoming), outgoing);
    } finally {
      manager.buildSessionProjection = buildProjection;
    }
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("an already attempted request skips the branch view until the conversation advances", async () => {
  const { session, faux, manager, errors } = await fixture(false, undefined, {
    "context-reconstructor": { noMidRunTrigger: false, trigger: { type: "context-tokens", value: 1500 } },
  });
  const buildProjection = manager.buildSessionProjection;
  try {
    const plannedFor: string[] = [];
    const retained = LONG_ANSWER.slice(0, 6400).trimEnd();
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      (context) => { plannedFor.push(userText(context)); return plan(`#2 start\n#2 truncate :${retained}`); },
      (context) => { plannedFor.push(userText(context)); return plan("#1 start\n#1 keep"); },
    ]);
    await session.prompt("Initial question.");
    const first = buildProjection.call(manager).messages;
    const edited = await session.extensionRunner.emitContext(first);
    assert.deepEqual(edited.find((message) => message.role === "assistant")?.content, [fauxText(retained)]);
    assert.equal(plannedFor.length, 1);

    manager.buildSessionProjection = () => { throw new Error("The same request should not need a branch view"); };
    assert.deepEqual(await session.extensionRunner.emitContext(first), edited);
    assert.deepEqual(errors, []);
    assert.equal(plannedFor.length, 1);

    manager.buildSessionProjection = buildProjection;
    manager.appendMessage({ role: "user", content: "New question.", timestamp: Date.now() });
    await session.extensionRunner.emitContext(manager.buildSessionProjection().messages);
    assert.equal(plannedFor.length, 2);
    assert.match(plannedFor[1], /New question\./);
  } finally {
    manager.buildSessionProjection = buildProjection;
    session.dispose();
  }
});

test("inline and tail summaries stay separate from a single THINK replacement in Pi requests", async () => {
  const { session, faux, chat, errors } = await fixture(true);
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage([
        fauxThinking(LONG_ANSWER), fauxText("First note."), fauxText("Second note."), fauxText("Keep the answer."),
      ]),
      plan('#2 start\n#2 truncate :Earlier reasoning.\n#3~4 truncate "Inline summary."\nsummary>\nTail: <node> & </context_message>.'),
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("Initial request.");
    await session.prompt("Continue.");
    assert.equal(userText(outgoing), [
      "Initial request.",
      '<context_message role="summary">\nInline summary.\n</context_message>',
      '<context_message role="summary">\nTail: <node> & &lt;/context_message&gt;.\n</context_message>',
      "Continue.",
    ].join("\n"));
    assert.equal(answerText(outgoing),
      '<context_message role="think">\nEarlier reasoning.\n</context_message>\nKeep the answer.');
    assert.deepEqual(outgoing.messages.map((message) => message.role),
      ["system", "user", "assistant", "user", "assistant", "user", "user"]);
    assert.match(chat.at(-1) ?? "", /2 entries dropped, 1 entry truncated; 3 entries kept, 2 summaries written/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("manual edits survive restart, reindex summaries, and stay on the branch that owns them", async () => {
  const first = await fixture(false);
  let forkPoint: string;
  let cacheLabel: string | undefined;
  try {
    first.faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      plan('#2 start\n#2 truncate :manual evidence\nsummary>\nfirst summary'),
    ]);
    await first.session.prompt("initial request");
    forkPoint = first.manager.getLeafId()!;
    await first.session.prompt("/reconstruct focus on evidence");
    assert.equal(first.faux.getPendingResponseCount(), 0);
    assert.equal(first.manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE).length, 1);
    cacheLabel = first.chat.at(-1)?.match(/\(CH\d+\.\d%\)/)?.[0];
    assert.ok(cacheLabel);
    assert.deepEqual(first.errors, []);
  } finally {
    first.session.dispose();
  }

  const reloaded = SessionManager.open(first.manager.getSessionFile()!, join(first.manager.getCwd(), "sessions"));
  const { session, faux, manager, errors, renderEntry } = await fixture(false, reloaded);
  try {
    const savedCard = manager.getBranch().find((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE)!;
    assert.doesNotMatch(renderEntry(savedCard) ?? "", /first summary/);
    const headline = renderEntry(savedCard, true, 2048)?.split("\n")[0];
    assert.match(headline ?? "", /-\d+ tokens, [\d.]+% compressed/);
    assert.ok(headline?.endsWith(cacheLabel));
    const expanded = renderEntry(savedCard, true) ?? "";
    assert.ok(expanded.includes('#2 start\n#2 truncate :manual evidence\nsummary>\nfirst summary'));
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      (context) => { requests.push(context); return plan("#3 start\n#3 drop"); },
      (context) => { requests.push(context); return fauxAssistantMessage("on the edited branch"); },
      (context) => { requests.push(context); return fauxAssistantMessage("on the original branch"); },
    ]);
    await session.prompt("/reconstruct");
    const nextCard = manager.getLeafEntry();
    assert.ok(savedCard.type === "custom" && nextCard?.type === "custom");
    const firstStats = readRecord(savedCard.data)?.stats;
    const nextStats = readRecord(nextCard.data)?.stats;
    assert.ok(firstStats && nextStats);
    assert.equal(nextStats.tokensBefore, firstStats.tokensAfter);
    await session.prompt("continue here");
    await session.navigateTree(forkPoint);
    await session.prompt("continue there");

    assert.match(userText(requests[0]), /#3 SUMMARY \[\d+ tok\] :first summary/);
    assert.doesNotMatch(userText(requests[1]), /first summary/);
    assert.equal(answerText(requests[1]), "manual evidence");
    assert.equal(answerText(requests[2]), LONG_ANSWER);
    assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("manual progress shows the guide, reused conversation and hint, then shows the Edit-Script", async () => {
  const { session, manager, faux, chat, renderEntry } = await fixture(false);
  try {
    let outgoing!: TranscriptContext;
    let chatDuringPlanning: string | undefined;
    faux.setResponses([
      fauxAssistantMessage("Evidence for the planner."),
      (context) => {
        chatDuringPlanning = chat.at(-1);
        assertRequestCard(renderEntry(manager.getLeafEntry()!, true, 2048), context);
        assert.match(hintText(context), /^User focus: "keep the evidence"\n/m);
        return fauxAssistantMessage('```text\n#2 start\n#2 truncate :short evidence\n```');
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    const sessionTokens = session.getContextUsage()?.tokens;
    assert.ok(sessionTokens);
    const { messages } = manager.buildSessionProjection();
    const system = messages.find((message) => message.role === "system");
    assert.ok(system);
    const tokensAfter = estimateTokens(system) + 4 + 4; // User and edited assistant text.
    await session.prompt("/reconstruct keep the evidence");
    assert.deepEqual(manager.buildSessionProjection().messages, messages);
    assert.match(chatDuringPlanning ?? "", /\[reconstruct\].*ctrl\+o.*planning prompt/);
    const usage = manager.getBranch().find((entry) => entry.type === "usage" && entry.kind === RECORD_TYPE);
    assert.ok(usage?.type === "usage");
    const cachePercent = (100 * usage.usage.cacheRead / sessionTokens).toFixed(1);
    const checkpoint = manager.getLeafEntry();
    assert.ok(checkpoint?.type === "custom");
    const stats = readRecord(checkpoint.data)?.stats;
    assert.equal(stats?.tokensBefore, sessionTokens);
    assert.equal(stats?.tokensAfter, tokensAfter);
    const delta = sessionTokens - tokensAfter;
    assert.equal(renderEntry(checkpoint, true, 2048),
      '[reconstruct] Context reconstructed: 0 entries dropped, 1 entry truncated; 2 entries kept, 0 summaries written; ' +
      `-${delta} tokens, ${Number((100 * delta / sessionTokens).toFixed(1))}% compressed. (CH${cachePercent}%)\n\n#2 start\n#2 truncate :short evidence`);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), "short evidence");
    assert.equal(userText(outgoing), "initial request\ncontinue");
  } finally {
    session.dispose();
  }
});

test("independent planning honors Pi retries and provider options with its cache disabled", async () => {
  const { session, manager, faux, errors, chat } = await fixture(false, undefined, {
    "context-reconstructor": { prefixMode: false },
    transport: "sse",
    thinkingBudgets: { high: 1000 },
    httpIdleTimeoutMs: 7000,
    websocketConnectTimeoutMs: 2000,
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1,
      provider: { maxRetries: 2, maxRetryDelayMs: 500, timeoutMs: 1234 } },
  });
  try {
    let normalSession: string | undefined;
    const plannerSessions: string[] = [];
    session.setThinkingLevel("high");
    const draft: Parameters<typeof faux.setResponses>[0][number] = (context, options) => {
      assert.equal(answerText(context), "The checks passed.");
      assert.ok(options?.sessionId);
      assert.notEqual(options.sessionId, normalSession);
      assert.equal(options.cacheRetention, "none");
      assert.equal(options.reasoning, "high");
      assert.deepEqual(options.thinkingBudgets, { high: 1000 });
      assert.equal(options.transport, "sse");
      assert.equal(options.timeoutMs, 1234);
      assert.equal(options.websocketConnectTimeoutMs, 2000);
      assert.equal(options.maxRetries, 2);
      assert.equal(options.maxRetryDelayMs, 500);
      plannerSessions.push(options.sessionId);
      return plannerSessions.length === 1
        ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "Service unavailable" })
        : plan('#2 start\n#2 truncate :Checks passed.');
    };
    faux.setResponses([
      (_context, options) => {
        normalSession = options?.sessionId;
        return fauxAssistantMessage("The checks passed.");
      },
      draft, draft,
    ]);
    await session.prompt("Verify the changelog.");
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /Context reconstructed/);
    assert.equal(normalSession, manager.getSessionId());
    assert.equal(plannerSessions.length, 2);
    assert.equal(plannerSessions[0], plannerSessions[1]);
    assert.equal(chat.filter((line) => line.includes("Asking the model for an edit plan")).length, 1);
    const usage = manager.getBranch().find((entry) => entry.type === "usage" && entry.kind === RECORD_TYPE);
    assert.ok(usage?.type === "usage");
    assert.equal(usage.usage.cacheRead, 0);
    assert.equal(usage.usage.cacheWrite, 0);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("reconstruct-ctx shows only indexed rows without sending them or adding session entries", async () => {
  const { session, manager, faux, errors, chat } = await fixture(false, undefined, {
    images: { autoResize: false },
    "context-reconstructor": { protectedMessages: ["USER"] },
  });
  try {
    let preview = "";
    const ui = session.extensionRunner.getUIContext();
    ui.custom = async () => { throw new Error("The preview should not open a dialog."); };
    ui.notify = (message, type) => {
      assert.equal(type, "info");
      preview = message;
    };
    faux.setResponses([
      fauxAssistantMessage("Evidence for the planner.\nSecond line. " + "More details. ".repeat(600)),
      (context) => {
        assert.ok(hintText(context).endsWith(`\nCompaction Hint:\n${preview}`));
        return plan("#2 start\n#2 truncate :Short evidence.");
      },
    ]);
    await session.prompt("initial request", {
      images: [{
        type: "image", mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3uoAAAAASUVORK5CYII=",
      }],
    });
    const entriesBefore = manager.getEntries().slice();
    await session.prompt("/reconstruct-ctx focus on evidence");
    assert.match(preview, /^#1 USER \[protected\] \[1 images\] "initial request\\n\[image\]"\n#2 ASSISTANT \[\d+ tok\] "Evidence for the planner\.\\nSecond line\. More details\. .*\.\.\."$/);
    assert.deepEqual(manager.getEntries(), entriesBefore);
    assert.equal(faux.getPendingResponseCount(), 1);
    await session.prompt("/reconstruct focus on evidence");
    assert.equal(faux.getPendingResponseCount(), 0);
    assert.match(chat.at(-1) ?? "", /Context reconstructed:/);
    const entriesAfter = manager.getEntries().slice();
    await session.prompt("/reconstruct-ctx");
    assert.match(preview, /\n#2 ASSISTANT \[\d+ tok\] :Short evidence\.$/);
    assert.deepEqual(manager.getEntries(), entriesAfter);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("dropping a tool call preserves the unlisted result as history", async () => {
  const { session, faux, chat } = await fixture(false);
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage([fauxThinking("look up the record"), fauxToolCall("lookup", {}, { id: "lookup" })]),
      fauxAssistantMessage("No result yet."),
      fauxAssistantMessage("This note can be removed."),
      plan("#0 start\n#1~3 drop\n#6~7 drop\nsummary>\nCheck the record later."),
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("Check the record.");
    await session.prompt("Temporary note.");
    await session.prompt("/reconstruct");
    const outcome = chat.at(-1) ?? "";
    await session.prompt("Continue.");
    assert.match(outcome, /Context reconstructed: 5 entries dropped, 0 entries truncated; 3 entries kept, 1 summary written/);
    assert.doesNotMatch(userText(outgoing), /Check the record\./);
    assert.doesNotMatch(userText(outgoing), /Temporary note/);
    assert.match(userText(outgoing), /<context_message role="toolresult" tool="lookup">\n.+\n<\/context_message>/);
    assert.match(userText(outgoing), /<context_message role="summary">\nCheck the record later\.\n<\/context_message>/);
    assert.equal(outgoing.messages.some((message) => message.role === "toolResult"), false);
  } finally {
    session.dispose();
  }
});

test("retries a result deletion that would reformat a call before start", async () => {
  const { session, manager, faux, chat } = await fixture(false);
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("lookup", {}, { id: "lookup" })),
      fauxAssistantMessage("The lookup finished."),
      plan("#3 start\n#3 drop\nsummary>\nDiscard this draft."),
      (context) => {
        assert.match(userText(context), /#2 TOOLCALL.*Use #2 start or earlier/);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return plan("#2 start\n#3 drop");
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("Look up the record.");
    await session.prompt("/reconstruct");
    assert.ok(chat.some((line) => /asking for a new plan/i.test(line)));
    await session.prompt("Continue.");
    assert.match(answerText(outgoing), /<context_message role="toolcall" tool="lookup">\n\{\}\n<\/context_message>/);
    assert.equal(outgoing.messages.some((message) => message.role === "toolResult"), false);
    assert.doesNotMatch(userText(outgoing), /Discard this draft/);
  } finally {
    session.dispose();
  }
});

test("rejects tool calls and unfinished scripts before applying a complete text reply", async () => {
  const { session, manager, faux, chat, renderEntry } = await fixture(false);
  try {
    let outgoing!: TranscriptContext;
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      fauxAssistantMessage([
        fauxText("Here is the draft."),
        fauxToolCall("reconstruct", { input: "#2 start\n#2 drop" }),
      ], { stopReason: "toolUse" }),
      (context) => {
        assert.match(hintText(context), /did not finish the edit plan/);
        assert.doesNotMatch(hintText(context), /Previous edit plan:/);
        return fauxAssistantMessage("#2 start\n#2 drop", { stopReason: "length" });
      },
      (context) => {
        assert.match(hintText(context), /Previous edit plan:\n#2 start\n#2 drop\n\nPrevious attempt rejected:.*output limit/);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return fauxAssistantMessage([fauxThinking("internal thoughts"), fauxText('#2 start\n#2 truncate :usable evidence')]);
      },
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    const rejected = manager.getBranch().find((entry) => renderEntry(entry)?.includes("did not finish the edit plan"));
    assert.ok(rejected);
    assert.match(renderEntry(rejected) ?? "", /ctrl\+o.*reply/);
    const expanded = renderEntry(rejected, true) ?? "";
    assert.match(expanded, /Here is the draft\./);
    assert.match(chat.at(-1) ?? "", /1 entry truncated/);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), "usable evidence");
  } finally {
    session.dispose();
  }
});

test("manual reconstruction explains failed attempts without a separate no-op card", async () => {
  const { session, manager, faux, chat, renderEntry } = await fixture(false, undefined, {
    "context-reconstructor": { protectedMessages: ["ASSISTANT"] },
  });
  try {
    let outgoing!: TranscriptContext;
    const rejectedDraft = '#0 start\n#1 drop\n#2 truncate :Replacement text.\nsummary>\nUnapplied summary.';
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      plan("#2 start\n#2 keep"),
      plan(rejectedDraft),
      (context) => {
        assert.match(hintText(context), /Previous attempt rejected: Line 3: #2 truncate: the entry is protected\./);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return fauxAssistantMessage("The opening evidence looks useful.");
      },
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Scripted provider failure." }),
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("/reconstruct");
    assert.deepEqual(chat, []);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /Asking the model for an edit plan/);
    assert.equal(faux.getPendingResponseCount(), 4);
    await session.prompt("/reconstruct");
    const rejected = manager.getBranch().find((entry) =>
      renderEntry(entry)?.includes("Attempt 1/3 rejected: Line 3: #2 truncate: the entry is protected."));
    const missing = manager.getBranch().find((entry) => renderEntry(entry)?.includes("did not return an edit plan"));
    assert.ok(rejected);
    assert.ok(renderEntry(rejected, true, 2048)?.endsWith(rejectedDraft));
    assert.ok(missing);
    assert.match(renderEntry(missing, true) ?? "", /The opening evidence looks useful/);
    assert.match(chat.at(-1) ?? "", /Reconstruction failed: Scripted provider failure/);
    assert.equal(faux.getPendingResponseCount(), 1);
    await session.prompt("continue");
    assert.equal(answerText(outgoing), LONG_ANSWER);
    assert.equal(userText(outgoing), "initial request\ncontinue");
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
      (context) => { hint = hintText(context); return plan("#2 start\n#2~4 keep"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    assert.match(hint, /^#2 THINK \[0 tok\]$/m);
    assert.match(hint, /^#3 THINK \[0 tok\]$/m);
    assert.match(hint, /^#4 THINK \[\d+ tok\] :Supplied reasoning summary\.$/m);
    assert.doesNotMatch(hint, /Reasoning redacted|opaque-provider-payload|signature-without-text/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("automatic reconstruction replaces opaque THINK with history in the assistant message", async () => {
  const seed = await fixture(false);
  seed.session.dispose();
  const model = seed.faux.getModel();
  const answer = fauxAssistantMessage([
    { ...fauxThinking(""), thinkingSignature: "opaque-provider-payload" },
    fauxText("Answer to preserve."),
  ]);
  seed.manager.appendMessage({ role: "system", content: "Fixed test instructions.", timestamp: 1 });
  seed.manager.appendMessage({ role: "user", content: "original request", timestamp: 2 });
  seed.manager.appendMessage({
    ...answer, api: model.api, model: model.id, provider: model.provider,
    usage: { ...answer.usage, output: 2005, reasoning: 2000, totalTokens: 2005 },
  });
  const { session, faux, errors, chat } = await fixture(true, seed.manager);
  try {
    const draft = '#2 start\n#2 truncate :The cache key was verified.';
    let outgoing: TranscriptContext | undefined;
    const reply = (context: TranscriptContext) => {
      if (userText(context).includes("Compaction Hint:")) {
        assert.match(userText(context), /^#2 THINK \[2000 tok\]$/m);
        return plan(draft);
      }
      outgoing = context;
      return fauxAssistantMessage("continued");
    };
    faux.setResponses([reply, reply, reply, reply]);
    await session.prompt("follow-up request");
    assert.ok(outgoing);
    assert.equal(userText(outgoing), "original request\nfollow-up request", chat.at(-1));
    assert.equal(answerText(outgoing),
      '<context_message role="think">\nThe cache key was verified.\n</context_message>\nAnswer to preserve.');
    assert.equal(outgoing.messages.some((message) =>
      message.role === "assistant" && message.content.some((block) => block.type === "thinking")), false);
    assert.match(chat.at(-1) ?? "", /0 summaries written; -19\d{2} tokens/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("an isolated format retry sends the same guide and full conversation with the draft and error in the final hint", async () => {
  const { session, manager, faux, chat } = await fixture(false, undefined, { "context-reconstructor": { prefixMode: false } });
  const broken = "#0 keep\n#1~2 drop\nsummary>\nThe earlier exchange is complete.";
  const corrected = "#1 start\n#1~2 drop\nsummary>\nThe earlier exchange is complete.";
  try {
    const requests: TranscriptContext[] = [];
    const planningLevels: (string | undefined)[] = [];
    faux.setResponses([
      (context) => { requests.push(context); return fauxAssistantMessage(LONG_ANSWER); },
      (context, options) => {
        requests.push(context);
        planningLevels.push(options?.reasoning);
        return plan(broken);
      },
      (context, options) => {
        requests.push(context);
        planningLevels.push(options?.reasoning);
        assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
        return plan(corrected);
      },
      (context) => { requests.push(context); return fauxAssistantMessage("continued"); },
    ]);
    session.setActiveToolsByName(["read"]);
    await session.prompt("completed request");
    session.setThinkingLevel("high");
    await session.prompt("/reconstruct keep the evidence");
    const [first, initial, retry] = requests;
    assert.ok(getCurrentTools(first.messages).some((tool) => tool.name === "read"));
    assert.deepEqual(getCurrentTools(initial.messages), []);
    assert.notDeepEqual(initial.messages[0], first.messages[0]);
    assert.deepEqual(initial.messages.map((message) => message.role), ["system", "user", "assistant", "user"]);
    assert.deepEqual(initial.messages[1], first.messages[1]);
    assert.equal(answerText(initial), LONG_ANSWER);
    assert.match(hintText(initial), /^User focus: "keep the evidence"\n/);
    assert.doesNotMatch(hintText(initial), /Previous attempt rejected|Previous edit plan/);
    assert.deepEqual(retry.messages.slice(0, -1), initial.messages.slice(0, -1));
    assert.equal(hintText(retry), `${hintText(initial)}\n\nPrevious edit plan:\n${broken}\n\nPrevious attempt rejected: The first line must be #N start.`);
    assert.deepEqual(planningLevels, ["high", "high"]);
    assert.ok(chat.some((line) => /asking for a new plan/i.test(line)));
    assert.match(chat.at(-1) ?? "", /2 entries dropped/);
    await session.prompt("continue");
    assert.deepEqual(requests[3].messages[0], requests[0].messages[0]);
    assert.equal(answerText(requests[3]), "");
    assert.equal(userText(requests[3]),
      '<context_message role="summary">\nThe earlier exchange is complete.\n</context_message>\ncontinue');
  } finally {
    session.dispose();
  }
});

test("planning honors Pi's image setting for images already in the conversation", async () => {
  const { session, manager, faux, errors } = await fixture(false, undefined, { images: { blockImages: true } });
  try {
    manager.appendMessage({
      role: "user", timestamp: 1, content: [
        fauxText("Inspect the attachment."),
        { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
      ],
    });
    let request!: TranscriptContext;
    faux.setResponses([(context) => { request = context; return plan("#1 start\n#1 keep"); }]);
    await session.prompt("/reconstruct");
    assert.deepEqual(request.messages[1], {
      role: "user", timestamp: 1, content: [fauxText("Inspect the attachment."), fauxText("Image reading is disabled.")],
    });
    assert.match(hintText(request), /^#1 USER \[\d+ tok\] \[1 images\]/m);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("planning reports insufficient room without dropping conversation messages", async () => {
  const { session, manager, faux, chat, errors } = await fixture(false);
  try {
    manager.appendMessage({ role: "user", timestamp: 1, content: LONG_ANSWER.repeat(8) });
    faux.setResponses([plan("#1 start\n#1 drop")]);
    await session.prompt("/reconstruct");
    assert.equal(faux.getPendingResponseCount(), 1);
    assert.equal(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    assert.match(chat.at(-1) ?? "", /conversation and its edit index exceed the model's context window/i);
    assert.deepEqual(errors, []);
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
      fauxAssistantMessage("#2 drop"),
      plan("#0 keep\n#2 drop"),
      plan("#0 keep\n#2 drop"),
      (context) => { outgoing = context; return fauxAssistantMessage("continued"); },
    ]);
    await session.prompt("initial request");
    await session.prompt("/reconstruct");
    assert.match(chat.at(-1) ?? "", /first line must be #N start/i);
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
      plan("#2 drop"),
      fauxAssistantMessage(marker),
      (context) => {
        const input = hintText(context);
        assert.match(input, /Previous attempt rejected: The model flagged this edit plan for rejection\./);
        assert.match(input, /Previous edit plan:\n<<<fail_current_reconstruct>>>/);
        assert.doesNotMatch(input, /#2 drop/);
        assert.match(input, /User focus: "keep the evidence"/);
        assert.match(input, /#2 ASSISTANT/);
        return fauxAssistantMessage(`\`\`\`text\n#2 start\n#2 drop\nsummary>\n${marker}\n\`\`\``);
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
    manager.branch(original);
    finish(plan("#1 start\n#1 drop"));
    await reconstruction;

    assert.equal(manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE), false);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
