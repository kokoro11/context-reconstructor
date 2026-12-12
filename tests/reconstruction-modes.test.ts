/** Verify shared plan acceptance and the history each reconstruction mode sees. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentText, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { readCheckpoint } from "../extensions/context-reconstructor/checkpoint.ts";
import { answerText, fixture, LONG_ANSWER, userText } from "./fixture.ts";

for (const mode of ["before request", "after reply", "manual"] as const) {
  test(`${mode} plans from saved messages and leaves downstream request rewrites transient`, async (t) => {
    const { session, manager, faux } = await fixture(t, false, {
      "context-reconstructor": {
        noMidRunTrigger: mode !== "before request",
        trigger: mode === "manual" ? { type: "never" } : { type: "context-tokens", value: 1500 },
      },
    }, {
      extensions: [(pi) => {
        pi.on("context", ({ messages }) => {
          for (const message of messages) {
            if (message.role === "user" && contentText(message.content) === "Saved question.") {
              message.content = "Request question.";
            } else if (message.role === "assistant" && message.content.length === 2) {
              message.content[1] = fauxText("Request sibling.");
            }
          }
        });
      }],
    });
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

    const hint = planning.messages.at(-1);
    assert.ok(hint?.role === "user");
    assert.match(contentText(hint.content), /^#1 USER \[\d+ tok\] :Saved question\./m);
    assert.match(contentText(hint.content), /^#3 ASSISTANT \[\d+ tok\] :Saved sibling\./m);
    assert.equal(answerText(planning), LONG_ANSWER + "\nSaved sibling.");
    assert.equal(answerText(outgoing), "Brief evidence.\nRequest sibling.");
    assert.equal(userText(outgoing), "Request question.\nContinue.");
    const entry = manager.getBranch().find(readCheckpoint);
    assert.ok(entry?.type === "compaction");
    assert.equal(entry.firstKeptEntryId, entry.id);
    assert.equal(entry.summary, "");
    assert.ok(readCheckpoint(entry)?.messages.some((item) => item.role === "assistant" &&
      contentText(item.content) === "Brief evidence.\nSaved sibling."));
  });
}

test("the first request can reconstruct the just-saved prompt", async (t) => {
  const { session, manager, faux } = await fixture(t, false, {
    "context-reconstructor": { trigger: { type: "context-tokens", value: 1500 } },
  });
  const original = "Initial evidence. ".repeat(500);
  let outgoing!: TranscriptContext;
  faux.setResponses([
    (context) => {
      assert.match(userText(context), /^#1 USER \[\d+ tok\] :Initial evidence/m);
      return fauxAssistantMessage("#1 start\n#1 truncate :Short prompt.");
    },
    (context) => {
      outgoing = context;
      return fauxAssistantMessage("Done.");
    },
  ]);
  await session.prompt(original);
  assert.equal(userText(outgoing), "Short prompt.");
  assert.ok(manager.getBranch().some(readCheckpoint));
  assert.ok(manager.getBranch().some((entry) => entry.type === "message" &&
    entry.message.role === "user" && contentText(entry.message.content) === original));
});

test("the next settlement handler previews the same reconstructed messages that Pi sends", async (t) => {
  let preview: TranscriptContext["messages"] | undefined;
  const { session, faux } = await fixture(t, true, undefined, {
    extensions: [(pi) => {
      pi.on("agent_before_settle", (event) => {
        if (event.entries.some((entry) => entry.type === "compaction")) {
          preview = event.context.llmMessages;
        }
      });
    }],
  });
  let outgoing!: TranscriptContext;
  faux.setResponses([
    fauxAssistantMessage(LONG_ANSWER),
    fauxAssistantMessage("#2 start\n#2 truncate :Brief evidence."),
    (context) => {
      outgoing = context;
      return fauxAssistantMessage("Done.");
    },
  ]);
  await session.prompt("Question.");
  assert.ok(preview);
  await session.prompt("Continue.");
  assert.deepEqual(preview, outgoing.messages.slice(0, -1));
  assert.equal(answerText(outgoing), "Brief evidence.");
});

test("manual reconstruction retries a draft that would increase the context", async (t) => {
  const { session, manager, faux } = await fixture(t, false);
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
  const stats = readCheckpoint(manager.getBranch().find(readCheckpoint))?.result;
  assert.ok(stats && stats.tokensAfter < stats.tokensBefore);
});
