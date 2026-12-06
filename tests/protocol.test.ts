/** Specify indexed edits, safe fallback, and replay without a model connection. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { indexHistory, RECORD_TYPE, renderHistory, type Row } from "../extensions/context-reconstructor/history.ts";
import { resolvePlan } from "../extensions/context-reconstructor/plan.ts";
import { compressionHint } from "../extensions/context-reconstructor/planner.ts";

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

test("the compaction hint uses the quote requiring the fewest escapes for each preview", () => {
  const session = SessionManager.inMemory(process.cwd());
  for (const content of [
    "Plain text",
    'Open "config.json" at C:\\work\nThen retry.',
    'He said "don\'t".',
    '"a" \'b\' `c',
    '"a" \'b\' `c`',
  ]) session.appendMessage({ role: "user", content, timestamp: 1 });
  const hint = compressionHint(indexHistory(session.buildSessionProjection()), 1024);
  assert.ok(hint);
  assert.deepEqual(hint.split("\n").slice(1).map((line) => line.slice(line.indexOf("] ") + 2)), [
    '"Plain text"',
    '\'Open "config.json" at C:\\\\work\\nThen retry.\'',
    '`He said "don\'t".`',
    '`"a" \'b\' \\`c`',
    '"\\"a\\" \'b\' `c`"',
  ]);
});

test("replays prefix, paired stubs, JSON replacements, and a multiline tail summary", () => {
  const session = history();
  const { messages } = session.buildSessionProjection();
  const rows = indexHistory(session.buildSessionProjection())!;
  assert.deepEqual(rows.map((row) => row.role), [
    "SYSTEM", "USER", "THINK", "TOOLCALL", "TOOLRESULT", "ASSISTANT", "USER",
  ]);
  const script = [
    "start #3", "drop #1~2", "truncate #3~4 128", 'truncate #5 "answer \\"ok\\"\\nnext"',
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
  assert.deepEqual(rendered[3].content, [
    fauxText("[Tool result: example]\n"), fauxText(`${"🦉".repeat(32)}...[TRUNCATED]`),
  ]);
  assert.equal(rendered[4].role, "assistant");
  assert.deepEqual(rendered[4].content, [{ type: "text", text: 'answer "ok"\nnext' }]);
  assert.equal(rendered[5], messages[5]);
  assert.equal(rendered[6].role, "user");
  assert.deepEqual(rendered[6].content,
    [fauxText('<context_summary_message role="summary">\nfirst line\nsecond line\n</context_summary_message>')]);
  assert.deepEqual(session.buildSessionProjection().messages, messages);
});

test("a numeric truncation keeps that many UTF-8 bytes from each indexed entry", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "user", timestamp: 1, content: "a".repeat(1100) });
  session.appendMessage(fauxAssistantMessage("x" + "🦉".repeat(300)));
  const rows = indexHistory(session.buildSessionProjection());
  const record = resolveEdits("start #1\ntruncate #1~#2 1000", rows);
  const rendered = renderHistory(rows, { changes: new Map(record.edits) });
  assert.equal(rendered[0].role, "user");
  assert.equal(rendered[1].role, "assistant");
  assert.equal(rendered[0].content, "a".repeat(1000) + "...[TRUNCATED]");
  assert.deepEqual(rendered[1].content, [{ type: "text", text: "x" + "🦉".repeat(249) + "...[TRUNCATED]" }]);

  session.appendCustomEntry(RECORD_TYPE, record);
  const after = indexHistory(session.buildSessionProjection());
  const again = resolveEdits("start #1\ntruncate #1 1004\ntruncate #2 0", after);
  const rerendered = renderHistory(after, { changes: new Map(again.edits) });
  assert.equal(rerendered[0].role, "user");
  assert.equal(rerendered[1].role, "assistant");
  assert.equal(rerendered[0].content, rendered[0].content);
  assert.deepEqual(rerendered[1].content, [{ type: "text", text: "...[TRUNCATED]" }]);
});

test("numeric truncation keeps whole THINK blocks up to the specified token limit", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage(fauxAssistantMessage([
    fauxThinking("a".repeat(512)),
    fauxThinking("b".repeat(513)),
    fauxThinking("c".repeat(12)),
    fauxThinking("d".repeat(13)),
    fauxText("visible answer"),
  ]));
  const rows = indexHistory(session.buildSessionProjection());
  const plan = resolveEdits("start #1\ntruncate #1~2 128\ntruncate #3~5 3", rows);
  const [rendered] = renderHistory(rows, { changes: new Map(plan.edits) });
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
  const plan = resolveEdits("start #1\ntruncate #1 128", rows);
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
  assert.equal(summary.role, "user");
  assert.deepEqual(summary.content,
    [fauxText('<context_summary_message role="summary">\nChecked the cache key.\n</context_summary_message>')]);
  assert.equal(answer.role, "assistant");
  assert.deepEqual(answer.content, [fauxText("visible answer")]);
});

test("truncate accepts double quotes, single quotes, and backticks as text delimiters", () => {
  const rows = indexHistory(history().buildSessionProjection());
  for (const [literal, text] of [
    [String.raw`"Verified \"key\".\nNext step."`, 'Verified "key".\nNext step.'],
    [String.raw`'It\'s "ready".\nC:\\repo'`, 'It\'s "ready".\nC:\\repo'],
    ['`Use \\`config.json\\` and ${name}.\\nC:\\\\repo`', "Use `config.json` and ${name}.\nC:\\repo"],
  ]) {
    const plan = resolveEdits(`start #1\ntruncate #1 ${literal}\ntruncate #5~6 ${literal}`, rows);
    assert.deepEqual(plan.edits, [
      [rows[1].key, { text }],
      [rows[5].key, { text, summary: true }],
      [rows[6].key, null],
    ], literal);
  }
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
  assert.equal(summary.role, "user");
  assert.deepEqual(summary.content,
    [fauxText('<context_summary_message role="summary">\nrevised tool work\n</context_summary_message>')]);
  session.branch(original);
  assert.equal(indexHistory(session.buildSessionProjection())?.some((row) => row.role === "SUMMARY"), false);
});

test("drop and truncate ranges leave protected entries in order", () => {
  const session = SessionManager.inMemory(process.cwd());
  session.appendMessage({ role: "system", timestamp: 1, content: "first instructions" });
  session.appendMessage({ role: "user", timestamp: 2, content: "original request" });
  session.appendMessage({ role: "system", timestamp: 3, content: "updated instructions" });
  session.appendMessage(fauxAssistantMessage("original answer"));
  const rows = indexHistory(session.buildSessionProjection());
  const apply = (instruction: string) => {
    const record = resolveEdits(`start #0\n${instruction}`, rows);
    assert.equal(record.warning, undefined);
    return renderHistory(rows, { changes: new Map(record.edits) });
  };

  assert.deepEqual(apply("drop #0~3"), [rows[0].message, rows[2].message]);

  const [system, user, update, assistant] = apply("truncate #0~3 4");
  assert.equal(system, rows[0].message);
  assert.equal(user.role, "user");
  assert.equal(user.content, "orig...[TRUNCATED]");
  assert.equal(update, rows[2].message);
  assert.equal(assistant.role, "assistant");
  assert.deepEqual(assistant.content, [fauxText("orig...[TRUNCATED]")]);

  const replaced = apply('truncate #0~3 "The request was answered."');
  assert.equal(replaced.length, 3);
  assert.equal(replaced[0], rows[0].message);
  assert.equal(replaced[1].role, "user");
  assert.deepEqual(replaced[1].content, [
    fauxText('<context_summary_message role="summary">\nThe request was answered.\n</context_summary_message>'),
  ]);
  assert.equal(replaced[2], rows[2].message);
});

test("malformed instructions reject the whole draft for correction", () => {
  const rows = indexHistory(history().buildSessionProjection());
  for (const invalid of [
    "drop_all_think", "drop_all_think -1", "drop_all_think 9007199254740992",
    "truncate #5", "truncate #3~4", 'truncate #1 "bad\\q"', "truncate #1 'bad\\q'",
    "truncate #1 `bad\\q`", "truncate #1 `mismatched'", "truncate #1 'closed' 'extra'",
    "truncate #5 -1", "truncate #5 1.5",
    "truncate #5 9007199254740992", "drop #5 10", "drop #5~##6", "not a command", "start #2",
  ]) {
    const plan = resolvePlan(`start #1\ndrop #6\n${invalid}\nsummary>\nDraft only.`, rows);
    assert.ok("reason" in plan, invalid);
    assert.equal(plan.retry, "format", invalid);
    assert.match(plan.reason, /^Line 3:/, invalid);
  }
});

test("the last valid drop_all_think limit applies from start, with keep and summary overrides", () => {
  const session = history();
  session.appendMessage(fauxAssistantMessage([
    fauxThinking("a".repeat(16)), fauxThinking("b".repeat(13)), fauxThinking("c".repeat(16)),
    fauxThinking("d".repeat(16)), fauxThinking("e".repeat(16)), fauxThinking("f".repeat(12)),
  ]));
  const rows = indexHistory(session.buildSessionProjection());
  const plan = resolveEdits([
    "start #8", "drop_all_think 0", "keep #9~#10", 'truncate #11 "Keep this finding."',
    "drop_all_think 3",
  ].join("\n"), rows);
  assert.deepEqual(new Map(plan.edits), new Map([
    [rows[8].key, null], [rows[11].key, { text: "Keep this finding.", summary: true }],
  ]));
});

test("bulk removal of signed THINK preserves its tool exchange as ordinary history", () => {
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
  const dropped = resolveEdits("start #2\ndrop #2~4", rows);
  assert.deepEqual(renderHistory(rows, { changes: new Map(dropped.edits) }), [rows[1].message]);

  const plan = resolveEdits('start #2\ntruncate #2~4 "Verified the result."', rows);
  const [user, summary] = renderHistory(rows, { changes: new Map(plan.edits) });
  assert.equal(user, rows[1].message);
  assert.equal(summary.role, "user");
  assert.deepEqual(summary.content,
    [fauxText('<context_summary_message role="summary">\nVerified the result.\n</context_summary_message>')]);

  session.appendCustomEntry(RECORD_TYPE, resolveEdits("start #2\ndrop_all_think 0", rows));
  const updated = indexHistory(session.buildSessionProjection());
  assert.deepEqual(updated.map((row) => row.role), ["SYSTEM", "USER", "TOOLCALL", "TOOLRESULT"]);
  const [originalUser, call, result] = renderHistory(updated);
  assert.equal(originalUser, rows[1].message);
  assert.equal(call.role, "assistant");
  assert.deepEqual(call.content, [fauxText("[Tool call] example {}")]);
  assert.equal(result.role, "custom");
  assert.deepEqual(result.content, [fauxText("[Tool result: example]\n"), fauxText("result")]);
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

test("overlapping instructions reject the entire draft and identify the conflicts", () => {
  const rows = indexHistory(history().buildSessionProjection());
  const plan = resolvePlan([
    "start #1", "drop #6", 'truncate #4 "Recorded an outcome."',
    "drop #2~5", "keep #5", "summary>", "Unapplied summary.",
  ].join("\n"), rows);
  assert.deepEqual(plan, {
    retry: "format",
    reason: [
      "Line 3: truncate #4 overlaps line 4 (drop #2~5) at #4.",
      "Line 5: keep #5 overlaps line 4 (drop #2~5) at #5.",
    ].join("\n"),
  });
});

test("edits aimed solely at protected entries reject the entire draft", () => {
  const session = history();
  session.appendMessage({ role: "system", timestamp: 7, content: "updated tool instructions" });
  session.appendMessage({ role: "system", timestamp: 8, content: "additional instructions" });
  const rows = indexHistory(session.buildSessionProjection());
  rows[5].protected = true;
  const plan = resolvePlan([
    "start #1", 'truncate #5 "Shorter answer."', "drop #7~8", "drop #0", "drop #2", "summary>", "Unapplied summary.",
  ].join("\n"), rows);
  assert.deepEqual(plan, {
    retry: "format",
    reason: [
      "Line 2: truncate #5: the entry is protected.",
      "Line 3: drop #7~8: every entry in the range is protected.",
      "Line 4: drop #0: the entry is protected.",
    ].join("\n"),
  });
});

test("skipped directives report their line, target, and reason", () => {
  const rows = indexHistory(history().buildSessionProjection());
  const script = [
    "start #2", "drop #1", "drop #3~2", "drop #99999999999999999999", "drop #2",
  ].join("\r\n");
  const plan = resolveEdits(script, rows);
  assert.deepEqual(plan.edits, [[rows[2].key, null]]);
  assert.equal(plan.warning, [
    "Line 2: skipped drop #1: the target starts before start #2.",
    "Line 3: skipped drop #3~2: the range starts after it ends.",
    "Line 4: skipped drop #99999999999999999999: the target is outside the index (#0~6).",
  ].join("\n"));
  const rendered = renderHistory(rows, { changes: new Map(plan.edits) });
  assert.equal(rendered[0], rows[0].message);
  assert.equal(rendered[1], rows[1].message);
});

test("dropping only a result replays the call arguments as history", () => {
  const session = history();
  const rows = indexHistory(session.buildSessionProjection());
  const record = resolveEdits("start #3\ndrop #4", rows);
  session.appendCustomEntry(RECORD_TYPE, record);
  const updated = indexHistory(session.buildSessionProjection());
  assert.deepEqual(updated.map((row) => row.role), ["SYSTEM", "USER", "THINK", "TOOLCALL", "ASSISTANT", "USER"]);
  const [system, user, assistant] = renderHistory(updated);
  assert.equal(system, rows[0].message);
  assert.equal(user, rows[1].message);
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.content[0], rows[2].block);
  assert.deepEqual(assistant.content[1], fauxText(`[Tool call] example ${JSON.stringify({ input: "value".repeat(60) })}`));
});

test("editing a result in place preserves its native tool call", () => {
  const rows = indexHistory(history().buildSessionProjection());
  const plan = resolveEdits('start #3\ntruncate #4 "shorter result"', rows);
  const result = renderHistory(rows, { changes: new Map(plan.edits) })[3];
  assert.equal(result.role, "toolResult");
  assert.equal(result.toolCallId, "call");
  assert.deepEqual(result.content, [{ type: "text", text: "shorter result" }]);
});

test("parallel tool history keeps surviving entries in order after a partial drop", () => {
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
  const rows = indexHistory(session.buildSessionProjection());
  const drop = resolveEdits("start #2\ndrop #2\ndrop #4", rows);
  const result = renderHistory(rows, { changes: new Map(drop.edits) });
  assert.deepEqual(result.slice(1), [
    { ...rows[3].message, content: [rows[3].block] }, rows[5].message,
  ]);

  session.appendCustomEntry(RECORD_TYPE, resolveEdits("start #2\ndrop #2", rows));
  const [, historicalCall, firstResult, secondResult] = renderHistory(indexHistory(session.buildSessionProjection()));
  assert.equal(historicalCall.role, "assistant");
  assert.deepEqual(historicalCall.content, [fauxText("[Tool call] second {}")]);
  assert.equal(firstResult.role, "custom");
  assert.deepEqual(firstResult.content, [fauxText("[Tool result: first]\n"), fauxText("first")]);
  assert.equal(secondResult.role, "custom");
  assert.deepEqual(secondResult.content, [fauxText("[Tool result: second]\n"), fauxText("second")]);
});

test("does not use positional edits on a transcript changed by another extension", () => {
  const projection = history().buildSessionProjection();
  const modified = structuredClone(projection.messages);
  modified.splice(2, 1);
  assert.equal(indexHistory(projection, modified), undefined);
});
