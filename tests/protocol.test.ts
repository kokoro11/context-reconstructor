/** Specify indexed edits, safe fallback, and replay without a model connection. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { indexHistory, RECORD_TYPE, renderHistory, type Row } from "../extensions/context-reconstructor/history.ts";
import { resolvePlan } from "../extensions/context-reconstructor/plan.ts";

function history() {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "system", timestamp: 1, content: "system instructions" });
  session.appendMessage({ role: "user", timestamp: 2, content: "original user text" });
  session.appendMessage(fauxAssistantMessage([
    fauxThinking("thoughts"), fauxToolCall("example", { input: "value".repeat(60) }, { id: "call" }),
  ]));
  session.appendMessage({
    role: "toolResult", toolCallId: "call", toolName: "example", isError: false, timestamp: 4,
    content: [{ type: "text", text: "🦉".repeat(120) }],
  });
  session.appendMessage(fauxAssistantMessage(fauxText("original answer")));
  session.appendMessage({ role: "user", timestamp: 6, content: "follow up" });
  return session;
}

function resolveEdits(script: string, rows: readonly Row[]) {
  const result = resolvePlan(script, rows);
  if ("reason" in result) assert.fail(result.reason);
  return result.record;
}

test("replays prefix, paired stubs, JSON replacements, and a multiline tail summary", () => {
  const session = history();
  const { messages } = session.buildSessionProjection();
  const rows = indexHistory(session.buildSessionProjection())!;
  assert.deepEqual(rows.map((row) => row.role), [
    "SYSTEM", "USER", "THINK", "TOOLCALL", "TOOLRESULT", "ASSISTANT", "USER",
  ]);
  const script = [
    "start #3", "drop #1~2", "truncate #3~4", 'truncate #5 "answer \\"ok\\"\\nnext"',
    "keep #6", "summary>", "first line", "second line",
  ].join("\n");
  session.appendCustomEntry(RECORD_TYPE, resolveEdits(script, rows));
  const updated = indexHistory(session.buildSessionProjection())!;
  const rendered = renderHistory(updated);
  assert.equal(rendered[0], messages[0]);
  assert.equal(rendered[1], messages[1]);
  assert.equal(rendered[2].role, "assistant");
  assert.equal(rendered[2].content[0], rows[2].block);
  assert.match(rendered[2].content[1].type === "text" ? rendered[2].content[1].text : "", /\[Tool call\] example .*\.{3}\[TRUNCATED\]$/);
  assert.equal(rendered[3].role, "custom");
  assert.equal(rendered[3].content, `[TOOLRESULT]\n${"🦉".repeat(32)}...[TRUNCATED]`);
  assert.equal(rendered[4].role, "assistant");
  assert.deepEqual(rendered[4].content, [{ type: "text", text: 'answer "ok"\nnext' }]);
  assert.equal(rendered[5], messages[5]);
  assert.equal(rendered[6].role, "custom");
  assert.equal(rendered[6].content, "[Context summary]\nfirst line\nsecond line");
  assert.deepEqual(session.buildSessionProjection().messages, messages);
});

test("a numeric truncation keeps that many UTF-8 bytes from each indexed entry", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", timestamp: 1, content: "a".repeat(1100) });
  session.appendMessage(fauxAssistantMessage("x" + "🦉".repeat(300)));
  const rows = indexHistory(session.buildSessionProjection());
  const record = resolveEdits("start #1\ntruncate #1~2 1000", rows);
  const rendered = renderHistory(rows, new Map(record.edits));
  assert.equal(rendered[0].role, "user");
  assert.equal(rendered[1].role, "assistant");
  assert.equal(rendered[0].content, "a".repeat(1000) + "...[TRUNCATED]");
  assert.deepEqual(rendered[1].content, [{ type: "text", text: "x" + "🦉".repeat(249) + "...[TRUNCATED]" }]);

  session.appendCustomEntry(RECORD_TYPE, record);
  const after = indexHistory(session.buildSessionProjection());
  const again = resolveEdits("start #1\ntruncate #1 1004\ntruncate #2 0", after);
  const rerendered = renderHistory(after, new Map(again.edits));
  assert.equal(rerendered[0].role, "user");
  assert.equal(rerendered[1].role, "assistant");
  assert.equal(rerendered[0].content, rendered[0].content);
  assert.deepEqual(rerendered[1].content, [{ type: "text", text: "...[TRUNCATED]" }]);
});

test("bare and numeric truncation keep whole THINK blocks up to the token limit", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage(fauxAssistantMessage([
    fauxThinking("a".repeat(512)),
    fauxThinking("b".repeat(513)),
    fauxThinking("c".repeat(12)),
    fauxThinking("d".repeat(13)),
    fauxText("visible answer"),
  ]));
  const rows = indexHistory(session.buildSessionProjection());
  const plan = resolveEdits("start #1\ntruncate #1\ntruncate #2\ntruncate #3~5 3", rows);
  const [rendered] = renderHistory(rows, new Map(plan.edits));
  assert.equal(rendered.role, "assistant");
  assert.deepEqual(rendered.content, [
    rows[1].block, rows[3].block, fauxText("vis...[TRUNCATED]"),
  ]);
  assert.equal(rendered.content[0], rows[1].block);
  assert.deepEqual(resolveEdits("start #1\ntruncate #1 127", rows).edits, [[rows[1].key, null]]);
});

test("signed thinking uses the reported token count when the turn has only one thinking block", () => {
  const session = SessionManager.inMemory(process.cwd());
  const answer = fauxAssistantMessage([{ ...fauxThinking(""), thinkingSignature: "ciphertext" }, fauxText("answer")]);
  session.appendMessage({ ...answer, usage: { ...answer.usage, reasoning: 160 } });
  const rows = indexHistory(session.buildSessionProjection());
  assert.ok("reason" in resolvePlan("start #1\ntruncate #1 160", rows));
  const plan = resolveEdits("start #1\ntruncate #1", rows);
  assert.deepEqual(plan.edits, [[rows[1].key, null]]);
});

test("quoted truncation replaces a single THINK block with an indexed summary", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage(fauxAssistantMessage([fauxThinking("long thought"), fauxText("visible answer")]));
  const rows = indexHistory(session.buildSessionProjection());
  const plan = resolveEdits('start #1\ntruncate #1 "Checked the cache key."', rows);
  session.appendCustomEntry(RECORD_TYPE, plan);
  const updated = indexHistory(session.buildSessionProjection());
  assert.deepEqual(updated.map((row) => row.role), ["SYSTEM", "SUMMARY", "ASSISTANT"]);
  const [summary, answer] = renderHistory(updated);
  assert.equal(summary.role, "custom");
  assert.equal(summary.content, "[Context summary]\nChecked the cache key.");
  assert.equal(answer.role, "assistant");
  assert.deepEqual(answer.content, [fauxText("visible answer")]);
});

test("range replacements occupy the first slot, and prior summaries can be changed or dropped", () => {
  const session = history();
  const original = session.getLeafId()!;
  const apply = (script: string) => {
    session.appendCustomEntry(RECORD_TYPE, resolveEdits(script, indexHistory(session.buildSessionProjection())!));
    return indexHistory(session.buildSessionProjection())!;
  };
  const first = apply('start #2\ntruncate #2~4 "tool work"\nsummary>\nold tail');
  assert.deepEqual(first.map((row) => row.role), ["SYSTEM", "USER", "SUMMARY", "ASSISTANT", "USER", "SUMMARY"]);
  const second = apply('start #2\ntruncate #2 "revised tool work"\ndrop #5');
  assert.deepEqual(second.map((row) => row.role), ["SYSTEM", "USER", "SUMMARY", "ASSISTANT", "USER"]);
  const summary = renderHistory(second)[2];
  assert.equal(summary.role, "custom");
  assert.equal(summary.content, "[Context summary]\nrevised tool work");
  session.branch(original);
  assert.equal(indexHistory(session.buildSessionProjection())?.some((row) => row.role === "SUMMARY"), false);
});

test("drop_all_think defaults to 128 tokens and accepts a per-block token limit", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage(fauxAssistantMessage([
    fauxThinking("a".repeat(512)),
    fauxThinking("b".repeat(513)),
    fauxThinking("c".repeat(600)),
    fauxThinking("d".repeat(601)),
    fauxText("visible answer"),
  ]));
  const rows = indexHistory(session.buildSessionProjection());
  assert.deepEqual(resolveEdits("start #2\ndrop_all_think", rows).edits, [
    [rows[2].key, null], [rows[3].key, null], [rows[4].key, null],
  ]);
  assert.deepEqual(resolveEdits("start #4\ndrop_all_think 150", rows).edits, [[rows[4].key, null]]);
  for (const limit of ["-1", "1.5", "9007199254740992"]) {
    assert.ok("reason" in resolvePlan(`start #1\ndrop_all_think ${limit}`, rows));
  }
  const raised = resolveEdits("start #4\ndrop_all_think\ndrop_all_think 150", rows);
  assert.deepEqual(raised.edits, [[rows[4].key, null]]);
  const reset = resolveEdits("start #2\ndrop_all_think 150\ndrop_all_think\ndrop_all_think -1", rows);
  assert.deepEqual(reset.edits, [[rows[2].key, null], [rows[3].key, null], [rows[4].key, null]]);
});

test("drop_all_think preserves explicit summaries, the prefix, and intact tool exchanges", () => {
  const session = history();
  session.appendMessage(fauxAssistantMessage([fauxThinking("more thoughts"), fauxText("second answer")]));
  session.appendMessage(fauxAssistantMessage([fauxThinking("thoughts without an answer")]));
  const projection = session.buildSessionProjection();
  const rows = indexHistory(projection);
  const tooLate = resolvePlan("start #3\ndrop_all_think 0", rows);
  assert.ok("reason" in tooLate);
  assert.equal(tooLate.retry, "rewrite");
  assert.match(tooLate.reason, /at or before #2/);

  const plan = resolveEdits('start #2\nkeep #2\ntruncate #7 "short thoughts"\ndrop_all_think 0', rows);
  session.appendCustomEntry(RECORD_TYPE, plan);
  const updated = indexHistory(session.buildSessionProjection());
  assert.deepEqual(updated.map((row) => row.role), [
    "SYSTEM", "USER", "TOOLCALL", "TOOLRESULT", "ASSISTANT", "USER", "SUMMARY", "ASSISTANT",
  ]);
  assert.deepEqual(renderHistory(updated), [
    ...projection.messages.slice(0, 2),
    { ...rows[3].message, content: [rows[3].block] },
    ...projection.messages.slice(3, 6),
    {
      role: "custom", customType: RECORD_TYPE, content: "[Context summary]\nshort thoughts",
      display: false, timestamp: rows[7].message.timestamp,
    },
    { ...rows[8].message, content: [rows[8].block] },
  ]);
  assert.deepEqual(session.buildSessionProjection().messages, projection.messages);
});

test("drop_all_think requests a new plan when signed thinking is tied to a native tool exchange", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", timestamp: 1, content: "invoke the tool" });
  session.appendMessage(fauxAssistantMessage([
    { ...fauxThinking("signed thoughts"), thinkingSignature: "signature" },
    fauxToolCall("example", {}, { id: "signed-call" }),
  ]));
  session.appendMessage({
    role: "toolResult", toolCallId: "signed-call", toolName: "example", isError: false, timestamp: 3,
    content: [{ type: "text", text: "result" }],
  });
  const rows = indexHistory(session.buildSessionProjection());
  const unsafe = resolvePlan("start #2\ndrop_all_think 0", rows);
  assert.ok("reason" in unsafe);
  assert.equal(unsafe.retry, "rewrite");
  assert.match(unsafe.reason, /tool exchange/);
  const threshold = resolvePlan("start #2\ntruncate #2 0", rows);
  assert.ok("reason" in threshold);
  assert.match(threshold.reason, /tool exchange/);

  const plan = resolveEdits("start #2\ndrop_all_think 0\ndrop #3~4", rows);
  assert.deepEqual(renderHistory(rows, new Map(plan.edits)), [rows[1].message]);
});

test("the rejection marker discards the entire draft wherever it occurs", () => {
  const rows = indexHistory(history().buildSessionProjection());
  const marker = "<<<fail_current_reconstruct>>>";
  for (const script of [
    `${marker}\nstart #2\ndrop #5`,
    `start #2\ndrop #5\nnot an instruction: ${marker}`,
    `start #2\ndrop #5\ntruncate #6 "prefix ${marker} suffix"`,
    `start #2\ndrop #5\nsummary>\nfirst line\nprefix ${marker} suffix`,
  ]) {
    const result = resolvePlan(script, rows);
    assert.ok("reason" in result, script);
    assert.equal(result.retry, "rewrite");
  }
});

test("malformed, conflicting, protected, and out-of-range directives keep their entries", () => {
  const session = history();
  session.appendMessage({ role: "system", timestamp: 7, content: "updated tool instructions" });
  const rows = indexHistory(session.buildSessionProjection())!;
  const script = [
    "start #0", "drop #0~1", 'truncate #1 "bad\\q"', "drop #3~2", "drop #5", "keep #5~6",
    "drop #6~7", "drop #99999999999999999999", "not a command", "drop #2",
  ].join("\r\n");
  const plan = resolveEdits(script, rows);
  assert.deepEqual(plan.edits, [[rows[2].key, null]]);
  const rendered = renderHistory(rows, new Map(plan.edits));
  assert.equal(rendered[0], rows[0].message);
  assert.equal(rendered.at(-1), rows[7].message);
  assert.ok("reason" in resolvePlan("start #1\ndrop #1\nstart #2\nsummary>\nignore", rows));
  assert.ok("reason" in resolvePlan("drop #1\nsummary>\nignore", rows));
  const badRange = resolvePlan("start #5\ndrop #5~#6", rows);
  assert.ok("reason" in badRange);
  assert.match(badRange.reason, /#A~B/);
  assert.equal(badRange.retry, undefined);
  for (const op of ["truncate #5 -1", "truncate #5 1.5", "truncate #5 9007199254740992", "drop #5 10"]) {
    assert.ok("reason" in resolvePlan(`start #5\n${op}`, rows), op);
  }
});

test("invalid tool edits preserve both sides without discarding unrelated edits", () => {
  const rows = indexHistory(history().buildSessionProjection())!;
  for (const invalid of ["drop #3", "drop #4", 'truncate #4~4 "separate summary"']) {
    const plan = resolveEdits(`start #2\n${invalid}\ndrop #5`, rows);
    assert.deepEqual(plan.edits, [[rows[5].key, null]]);
  }
  const plan = resolveEdits('start #3\ntruncate #4 "shorter result"', rows);
  const result = renderHistory(rows, new Map(plan.edits))[3];
  assert.equal(result.role, "toolResult");
  assert.equal(result.toolCallId, "call");
  assert.deepEqual(result.content, [{ type: "text", text: "shorter result" }]);
});

test("a detached parallel result cannot interrupt the remaining native exchange", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", timestamp: 1, content: "do both jobs" });
  session.appendMessage(fauxAssistantMessage([
    fauxToolCall("first", {}, { id: "first" }), fauxToolCall("second", {}, { id: "second" }),
  ]));
  for (const toolCallId of ["first", "second"]) {
    session.appendMessage({
      role: "toolResult", toolCallId, toolName: toolCallId, isError: false, timestamp: 3,
      content: [{ type: "text", text: toolCallId }],
    });
  }
  const rows = indexHistory(session.buildSessionProjection())!;
  const blocked = resolvePlan("start #2\ntruncate #2\ntruncate #4", rows);
  assert.ok("reason" in blocked);
  assert.match(blocked.reason, /tool exchange/);
  const drop = resolveEdits("start #2\ndrop #2\ndrop #4", rows);
  const result = renderHistory(rows, new Map(drop.edits));
  assert.deepEqual(result.slice(1), [
    { ...rows[3].message, content: [rows[3].block] }, rows[5].message,
  ]);
});

test("does not use positional edits on a transcript changed by another extension", () => {
  const projection = history().buildSessionProjection();
  const modified = structuredClone(projection.messages);
  modified.splice(2, 1);
  assert.equal(indexHistory(projection, modified), undefined);
});
