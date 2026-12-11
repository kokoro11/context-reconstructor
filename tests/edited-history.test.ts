/** Specify reuse and invalidation of the active branch's edited history. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createEditedHistory } from "../extensions/context-reconstructor/edited-history.ts";
import { indexHistory, RECORD_TYPE, renderHistory, type RecordData } from "../extensions/context-reconstructor/history.ts";

test("a saved reconstruction is reused for previews and extended with new messages", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", content: "Question", timestamp: 1 });
  const reply = session.appendMessage(fauxAssistantMessage("Original answer"));
  const original = session.buildSessionProjection();
  const edit = { text: "Short answer" };
  const key = `${reply}:0:0`;
  const rendered = renderHistory(indexHistory(original), { changes: new Map([[key, edit]]) });
  const entryId = session.appendCustomEntry(RECORD_TYPE, { version: 1, edits: [[key, edit]] } satisfies RecordData);
  const cache = createEditedHistory();
  cache.remember(original, rendered, { tip: entryId });
  assert.equal(cache.read(session.buildSessionProjection()), rendered);

  const followUp = { role: "user", content: "Continue", timestamp: 2 } as const;
  session.appendMessage(followUp);
  const incoming = structuredClone([...original.messages, followUp]);
  assert.equal(cache.canReuseRequest(session, incoming), true);
  assert.equal(rendered.length, 3);
  assert.equal(rendered[2], followUp);
  const outgoing = cache.request(incoming);
  assert.equal(outgoing, rendered);
  assert.equal(outgoing[2], incoming[2]);
});

test("a rewritten request replaces the cache without changing the saved view", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", content: "Question", timestamp: 1 });
  session.appendCustomEntry(RECORD_TYPE, { version: 1, edits: [], summary: "Carry this fact." } satisfies RecordData);
  const projection = session.buildSessionProjection();
  const cache = createEditedHistory();
  cache.read(projection);

  const changed = [{ role: "user" as const, content: "Different question", timestamp: 1 }];
  assert.equal(cache.canReuseRequest(session, changed), false);
  const rendered = renderHistory(indexHistory(projection, changed)!);
  cache.remember(projection, rendered, { request: changed });

  const sameRequest = structuredClone(changed);
  changed[0].content = "A later handler changed the request";
  assert.equal(cache.canReuseRequest(session, sameRequest), true);
  assert.equal(cache.request(sameRequest), rendered);
  assert.equal(cache.canReuseRequest(session, projection.messages), false);

  const saved = cache.read(projection);
  const question = saved[0];
  assert.ok(question.role === "user");
  assert.equal(question.content, "Question");
  assert.equal(cache.canReuseRequest(session, projection.messages), true);
});

test("outgoing requests reuse the cached list for unchanged messages, edits, and summaries", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", content: "Question", timestamp: 1 });
  const reply = session.appendMessage(fauxAssistantMessage("Original answer"));
  session.appendCustomEntry(RECORD_TYPE, {
    version: 1, edits: [[`${reply}:0:0`, { text: "Short answer" }]],
    summary: "Carry this fact.",
  } satisfies RecordData);
  const projection = session.buildSessionProjection();
  const cache = createEditedHistory();
  const view = cache.read(projection);
  const rawRequest = structuredClone(projection.messages);
  const outgoing = cache.request(rawRequest);
  assert.equal(outgoing, view);
  assert.equal(outgoing[0], rawRequest[0]);
  assert.equal(cache.request(structuredClone(projection.messages)), outgoing);
});

test("static reads rebuild a shared request list from saved history", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", content: "Question", timestamp: 1 });
  session.appendCustomEntry(RECORD_TYPE, { version: 1, edits: [], summary: "Carry this fact." } satisfies RecordData);
  const projection = session.buildSessionProjection();
  const cache = createEditedHistory();
  cache.read(projection);
  const outgoing = cache.request(structuredClone(projection.messages));
  outgoing.shift();

  const saved = cache.read(projection);
  assert.notEqual(saved, outgoing);
  assert.equal(saved.length, 2);
  assert.equal(saved[0], projection.messages[0]);
});

test("mutating a retained block in a cached edit leaves the saved reply intact", () => {
  const session = SessionManager.inMemory(process.cwd());
  const reply = session.appendMessage(fauxAssistantMessage([fauxText("Original answer"), fauxText("Original note")]));
  session.appendCustomEntry(RECORD_TYPE, {
    version: 1, edits: [[`${reply}:0:0`, { text: "Short answer" }]],
  } satisfies RecordData);
  const projection = session.buildSessionProjection();
  const cache = createEditedHistory();
  cache.read(projection);
  const [outgoing] = cache.request(structuredClone(projection.messages));
  assert.ok(outgoing.role === "assistant" && outgoing.content[1].type === "text");
  outgoing.content[1].text = "Changed by a later handler";

  const [savedAnswer] = session.buildSessionProjection().messages;
  assert.ok(savedAnswer.role === "assistant");
  assert.deepEqual(savedAnswer.content, [fauxText("Original answer"), fauxText("Original note")]);
});

test("an edit to older session content replaces the cached prefix", () => {
  const session = SessionManager.inMemory(process.cwd());
  const question = session.appendMessage({ role: "user", content: "Question", timestamp: 1 });
  session.appendCustomEntry(RECORD_TYPE, { version: 1, edits: [], summary: "Carry this fact." } satisfies RecordData);
  const cache = createEditedHistory();
  const before = cache.read(session.buildSessionProjection());
  session.appendContextEdit(question, { content: "Native edit" });
  const projection = session.buildSessionProjection();
  assert.equal(cache.canReuseRequest(session, projection.messages), false);
  const after = cache.read(projection);
  assert.notEqual(after, before);
  const amended = after[0];
  assert.ok(amended.role === "user");
  assert.equal(amended.content, "Native edit");
});

test("a new tool result extends the cached history after a settled summary", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage(fauxAssistantMessage("Original answer"));
  session.appendCustomEntry(RECORD_TYPE, { version: 1, edits: [], summary: "Carry this fact." } satisfies RecordData);
  session.appendMessage(fauxAssistantMessage(fauxToolCall("lookup", {}, { id: "call" })));
  const cache = createEditedHistory();
  const rendered = cache.read(session.buildSessionProjection());

  session.appendMessage({
    role: "toolResult", toolCallId: "call", toolName: "lookup", isError: false, timestamp: 2,
    content: [{ type: "text", text: "Evidence" }],
  });
  const incoming = structuredClone(session.buildSessionProjection().messages);
  assert.equal(cache.canReuseRequest(session, incoming), true);
  const outgoing = cache.request(incoming);
  assert.deepEqual(outgoing.map((message) => message.role), ["assistant", "user", "assistant", "toolResult"]);
  assert.equal(outgoing.at(-1), incoming.at(-1));
  assert.equal(rendered.length, 4);
});

test("a late tool result still goes before a saved tail summary", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage(fauxAssistantMessage(fauxToolCall("lookup", {}, { id: "call" })));
  session.appendCustomEntry(RECORD_TYPE, { version: 1, edits: [], summary: "Carry this fact." } satisfies RecordData);
  const cache = createEditedHistory();
  assert.deepEqual(cache.read(session.buildSessionProjection()).map((message) => message.role), ["assistant", "user"]);

  session.appendMessage({
    role: "toolResult", toolCallId: "call", toolName: "lookup", isError: false, timestamp: 2,
    content: [{ type: "text", text: "Evidence" }],
  });
  const projection = session.buildSessionProjection();
  assert.equal(cache.canReuseRequest(session, projection.messages), false);
  const updated = cache.read(projection);
  assert.deepEqual(updated.map((message) => message.role), ["assistant", "toolResult", "user"]);
});
