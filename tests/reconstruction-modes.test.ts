/** Verify shared plan acceptance and the history each reconstruction mode sees. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentText, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import { readRecord, RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

for (const mode of ["before request", "after reply", "manual"] as const) {
  test(`${mode} plans from the right history and keeps request changes outside edited entries`, async () => {
    const faux = fauxProvider({ models: [{ id: "editor", contextWindow: 8192, maxTokens: 2048 }] });
    const { session, manager, errors } = await fixture(false, undefined, {
      "context-reconstructor": {
        noMidRunTrigger: mode !== "before request",
        trigger: mode === "manual" ? { type: "never" } : { type: "context-tokens", value: 1500 },
      },
    }, undefined, {
      provider: faux.provider,
      model: faux.getModel(),
      extensions: [(pi) => {
        // Pi applies `context` handlers before the reconstruction handler sees the request.
        pi.on("context", ({ messages }) => {
          for (const message of messages) {
            if (message.role === "user" && contentText(message.content) === "Saved question.") {
              message.content = "Request question.";
            } else if (message.role === "assistant" && message.content.length === 2) {
              message.content[0] = fauxText("Request evidence. ".repeat(430));
              message.content[1] = fauxText("Request sibling.");
            }
          }
        });
      }],
    });
    try {
      let planning!: TranscriptContext;
      let outgoing!: TranscriptContext;
      faux.setResponses([
        fauxAssistantMessage([fauxText(LONG_ANSWER), fauxText("Saved sibling.")]),
        (context) => {
          planning = context;
          return fauxAssistantMessage("#2 start\n#2 truncate :Brief evidence.");
        },
        (context) => {
          outgoing = context;
          return fauxAssistantMessage("Continued.");
        },
      ]);
      await session.prompt("Saved question.");
      if (mode === "manual") await session.prompt("/reconstruct");
      await session.prompt("Continue.");

      const prefix = mode === "before request" ? "Request" : "Saved";
      const hint = planning.messages.at(-1);
      assert.ok(hint?.role === "user");
      assert.match(contentText(hint.content), new RegExp(`^#1 USER \\[\\d+ tok\\] :${prefix} question\\.`, "m"));
      assert.match(contentText(hint.content), new RegExp(`^#3 ASSISTANT \\[\\d+ tok\\] :${prefix} sibling\\.`, "m"));
      assert.equal(answerText(planning), (mode === "before request" ? "Request evidence. ".repeat(430) : LONG_ANSWER) + `\n${prefix} sibling.`);
      assert.equal(answerText(outgoing), "Brief evidence.\nRequest sibling.");
      assert.equal(userText(outgoing), "Request question.\nContinue.");
      assert.ok(manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE));

      const request = manager.buildSessionProjection().messages;
      const buildProjection = manager.buildSessionProjection;
      try {
        manager.buildSessionProjection = () => assert.fail("The rewritten request and its new tail should hit the cache");
        const repeated = await session.extensionRunner.emitContext(request);
        const edited = repeated.find((message) => message.role === "assistant");
        assert.deepEqual(edited?.content, [fauxText("Brief evidence."), fauxText("Request sibling.")]);
      } finally {
        manager.buildSessionProjection = buildProjection;
      }
      assert.deepEqual(errors, []);
    } finally {
      session.dispose();
    }
  });
}

test("a mismatched assistant entry type fails before planning and does not retry on the same history", async () => {
  const { session, manager, faux, chat, errors } = await fixture(false, undefined, {
    "context-reconstructor": { noMidRunTrigger: false, trigger: { type: "context-tokens", value: 1500 } },
  });
  try {
    faux.setResponses([fauxAssistantMessage(LONG_ANSWER), fauxAssistantMessage("#2 start\n#2 drop")]);
    await session.prompt("Question.");
    const request = structuredClone(manager.buildSessionProjection().messages);
    const reply = request.find((message) => message.role === "assistant")!;
    reply.content[0] = fauxThinking("Changed entry type.");

    assert.deepEqual(await session.extensionRunner.emitContext(request), request);
    assert.deepEqual(await session.extensionRunner.emitContext(request), request);
    assert.equal(faux.getPendingResponseCount(), 1);
    assert.equal(chat.length, 1);
    assert.match(chat[0], /Reconstruction failed: The request has a different number or type/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("manual reconstruction retries a draft that would increase the context", async () => {
  const { session, manager, faux, errors } = await fixture(false);
  try {
    let retry = "";
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      fauxAssistantMessage("#2 start\nsummary>\nAdd a checkpoint."),
      (context) => {
        retry = userText(context);
        return fauxAssistantMessage("#2 start\n#2 truncate :Brief evidence.");
      },
    ]);
    await session.prompt("Question.");
    await session.prompt("/reconstruct");
    assert.match(retry, /Previous attempt rejected: The edit plan would not reduce the context size\./);
    const entry = manager.getBranch().find((item) => item.type === "custom" && item.customType === RECORD_TYPE);
    assert.ok(entry?.type === "custom");
    const stats = readRecord(entry.data)?.stats;
    assert.ok(stats && stats.tokensBefore !== null && stats.tokensAfter < stats.tokensBefore);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
