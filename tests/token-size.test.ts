/** Verify bounded JSON previews and token accounting against Pi and native JSON. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { estimateTokens, SessionManager } from "@earendil-works/pi-coding-agent";
import { RECORD_TYPE, type RecordData } from "../extensions/context-reconstructor/history.ts";
import { jsonLength, jsonPrefix } from "../extensions/context-reconstructor/json-shape.ts";
import { sessionTokens } from "../extensions/context-reconstructor/session-size.ts";
import { messageTokens } from "../extensions/context-reconstructor/token-size.ts";

test("JSON measurements match native escaping and prefix boundaries", () => {
  const args = {
    '\u0000"key': ["Line\n\t\"\\", "🦉", "\uD800", "\uDC00", undefined, null, -0, Infinity, true],
    omitted: undefined,
    object: { "2": 1e21, "1": 1e-7, date: new Date("2026-01-01") },
  };
  const native = JSON.stringify(args);
  assert.equal(jsonLength(args), native.length);
  for (let i = 0; i <= native.length + 1; i++) {
    assert.equal(jsonPrefix(args, i), native.slice(0, i), `max ${i} characters`);
  }
});

test("a bounded JSON preview leaves the rest of the arguments unread", () => {
  const args = {
    text: "0123456789".repeat(10_000),
    get later(): string { throw new Error("This field is outside the preview"); },
  };
  assert.equal(jsonPrefix(args, 14), '{"text":"01234');
});

test("messages with tool data keep Pi's per-message token counts", () => {
  const parameters = { type: "object", properties: { value: { type: "string", description: "A string 🎈" } } };
  const assistant = fauxAssistantMessage([fauxText("Look up the record."), fauxToolCall("lookup", { query: "x\n🦉", limit: 3 })]);
  const system = {
    role: "system" as const, timestamp: 0, content: [fauxText("Prompt")], sections: { one: "Rules", removed: null },
    toolsAdded: [{ name: "lookup", description: "Find the record", parameters }],
  };
  assert.equal(messageTokens(assistant), estimateTokens(assistant));
  assert.equal(messageTokens(system), estimateTokens(system));
});

test("session size uses a newer reply or checkpoint plus only the messages after it", () => {
  const session = SessionManager.inMemory(process.cwd());
  const estimated = fauxAssistantMessage("The actual count is much larger than this text.");
  session.appendMessage({ ...estimated, usage: { ...estimated.usage, totalTokens: 10_000 } });
  const followUp = { role: "user", content: "Continue", timestamp: 2 } as const;
  session.appendMessage(followUp);
  assert.equal(sessionTokens(session, [], false), 10_002);

  session.appendCustomEntry(RECORD_TYPE, {
    version: 1, edits: [], stats: { kept: 2, tokensBefore: 10_002, tokensAfter: 800 },
  } satisfies RecordData);
  session.appendMessage(followUp);
  assert.equal(sessionTokens(session, [], true), 802);
});

test("repeated token checks reuse the validation of a saved checkpoint", () => {
  const session = SessionManager.inMemory(process.cwd());
  let editReads = 0;
  session.appendCustomEntry(RECORD_TYPE, {
    version: 1,
    get edits(): RecordData["edits"] {
      editReads++;
      return [["reply:0:0", { text: "Evidence." }]];
    },
    stats: { kept: 2, tokensBefore: 10_000, tokensAfter: 800 },
  } satisfies RecordData);
  assert.equal(sessionTokens(session, [], true), 800);
  const firstReads = editReads;
  assert.ok(firstReads > 0);

  assert.equal(sessionTokens(session, [], true), 800);
  assert.equal(editReads, firstReads);
});
