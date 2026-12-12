/** Specify indexed edits, safe fallback, and replay without a model connection. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { indexHistory, renderHistory, type Row } from "../extensions/context-reconstructor/history.ts";
import { resolvePlan } from "../extensions/context-reconstructor/plan.ts";
import { compressionHint, preparePlan } from "../extensions/context-reconstructor/planner.ts";

function history(): AgentMessage[] {
  return [
    { role: "system", timestamp: 1, content: "system instructions" },
    { role: "user", timestamp: 2, content: "original user text" },
    fauxAssistantMessage([
      fauxThinking("thoughts"), fauxToolCall("example", { input: "value".repeat(60) }, { id: "call" }),
    ]),
    {
      role: "toolResult", toolCallId: "call", toolName: "example", isError: false, timestamp: 4,
      content: [{ type: "text", text: "🦉".repeat(120) }],
    },
    fauxAssistantMessage(fauxText("original answer")),
    { role: "user", timestamp: 6, content: "follow up" },
  ];
}

function resolveEdits(script: string, rows: readonly Row[]) {
  const result = resolvePlan(script, rows);
  if ("reason" in result) {
    assert.fail(result.reason);
  }
  return result;
}

test("the compaction hint uses the shortest single-line literal for each preview", () => {
  const messages: AgentMessage[] = [];
  messages.push({ role: "system", content: "first instructions", timestamp: 1 });
  for (const content of [
    "Plain text",
    'Open "配置.json" at C:\\work',
    'Open "config.json" at C:\\work\r\nThen retry.',
    'He said "don\'t".\nThen retry.',
    '"a" \'b\' `c`\t',
    "Trailing spaces  ",
    "\x1b[0m",
  ]) {
    messages.push({ role: "user", content, timestamp: 2 });
  }
  messages.push({ role: "system", content: "updated instructions", timestamp: 3 });
  const hint = compressionHint(indexHistory(messages), 1024);
  assert.ok(hint);
  assert.deepEqual(hint.replace(/\[\d+ tok\]/g, "[tokens]").split("\n"), [
    "#1 USER [tokens] :Plain text",
    '#2 USER [tokens] :Open "配置.json" at C:\\work',
    String.raw`#3 USER [tokens] 'Open "config.json" at C:\\work\r\nThen retry.'`,
    "#4 USER [tokens] `He said \"don't\".\\nThen retry.`",
    '#5 USER [tokens] "\\"a\\" \'b\' `c`\\t"',
    "#6 USER [tokens] :Trailing spaces  ",
    '#7 USER [tokens] "\\u001b[0m"',
    "#8 SYSTEM [protected]",
  ]);
});

test("the hint counts current images separately from text previews", () => {
  const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
  const rows = indexHistory([
    {
      role: "user", content: [fauxText("Caption. " + "a".repeat(160)), image, image], timestamp: 1,
    },
    fauxAssistantMessage(fauxToolCall("example", {}, { id: "call" })),
    {
      role: "toolResult", toolCallId: "call", toolName: "example", isError: false, content: [image], timestamp: 3,
    },
    { role: "user", content: "[image] is plain text.", timestamp: 4 },
  ]);
  const hint = compressionHint(rows, 1024);
  assert.ok(hint);
  const header = /^#1 USER \[\d+ tok\] \[2 images\]/.exec(hint)?.[0];
  assert.ok(header);
  assert.equal(compressionHint(rows.slice(0, 2), header.length), header);
  assert.equal(compressionHint(rows.slice(0, 2), header.length - 1), undefined);
  assert.match(hint, /^#3 TOOLRESULT \[\d+ tok\] \[1 images\] :\[image\]$/m);
  assert.match(hint, /^#4 USER \[\d+ tok\] :\[image\] is plain text\.$/m);

  const plan = resolveEdits("#1 start\n#1 truncate 8\n#3 truncate :The result was reviewed.", rows);
  const updated = renderHistory(rows, plan);
  assert.doesNotMatch(compressionHint(indexHistory(updated), 1024) ?? "", /\[\d+ images\]/);
  const [user, , result] = updated;
  assert.equal(user.role, "user");
  assert.equal(user.content, "Caption....[TRUNCATED]");
  assert.equal(result.role, "toolResult");
  assert.equal(result.toolCallId, "call");
  assert.deepEqual(result.content, [fauxText("The result was reviewed.")]);
});

test("a rejected draft that still fits reuses the hint without reading the indexed text again", () => {
  const messages: AgentMessage[] = [];
  let reads = 0;
  messages.push({
    role: "user", timestamp: 1,
    get content() {
      reads++;
      return "Evidence for the plan. ".repeat(20);
    },
  });
  const model = fauxProvider({ models: [{ id: "editor", contextWindow: 8192, maxTokens: 2048 }] }).getModel();
  const build = preparePlan({ model, messages: convertToLlm(messages), prefixMode: false }, indexHistory(messages), "");
  const first = build();
  assert.ok(first);
  const firstReads = reads;

  const retry = build({ reason: "Keep the explanation.", draft: "#1 start\n#1 drop" });
  assert.ok(retry);
  assert.equal(retry.hint, first.hint);
  assert.match(retry.input, /Previous attempt rejected: Keep the explanation\.$/);
  assert.equal(reads, firstReads);
});

test("a long rejected draft shortens the hint previews without renumbering the rows", () => {
  const messages: AgentMessage[] = [];
  for (let i = 0; i < 36; i++) {
    messages.push({ role: "user", timestamp: i, content: "Evidence for the plan. ".repeat(10) });
  }
  const model = fauxProvider({ models: [{ id: "editor", contextWindow: 8192, maxTokens: 2048 }] }).getModel();
  const build = preparePlan({ model, messages: convertToLlm(messages), prefixMode: false }, indexHistory(messages), "");
  const first = build();
  const retry = build({ reason: "Each row may be targeted only once.", draft: "#1 start\n" + "#1 keep\n".repeat(220) });
  assert.ok(first && retry);
  assert.ok(retry.hint.length < first.hint.length);
  const headings = /^#\d+ USER \[\d+ tok\]/gm;
  assert.deepEqual(retry.hint.match(headings), first.hint.match(headings));
});

test("renders a prefix, paired stubs, literal replacements, and a multiline tail summary", () => {
  const messages = history();
  const rows = indexHistory(messages);
  assert.deepEqual(rows.map((row) => row.role), [
    "SYSTEM", "USER", "THINK", "TOOLCALL", "TOOLRESULT", "ASSISTANT", "USER",
  ]);
  const script = [
    "#3 start", "#1~2 drop", "#3~4 truncate 128", '#5 truncate :answer "ok"\\nnext',
    "#6 keep", "summary>", "first line", "second line",
  ].join("\n");
  const rendered = renderHistory(rows, resolveEdits(script, rows));
  assert.equal(rendered[0], messages[0]);
  assert.equal(rendered[1], messages[1]);
  assert.equal(rendered[2].role, "assistant");
  assert.equal(rendered[2].content[0], rows[2].block);
  assert.deepEqual(rendered[2].content[1], fauxText(
    `<context_message role="toolcall" tool="example">\n{"input":"${"value".repeat(22)}val…"}\n</context_message>`,
  ));
  assert.equal(rendered[3].role, "custom");
  assert.deepEqual(rendered[3].content, [
    fauxText(`<context_message role="toolresult" tool="example">\n${"🦉".repeat(32)}...[TRUNCATED]\n</context_message>`),
  ]);
  assert.equal(rendered[4].role, "assistant");
  assert.deepEqual(rendered[4].content, [{ type: "text", text: 'answer "ok"\\nnext' }]);
  assert.equal(rendered[5], messages[5]);
  assert.equal(rendered[6].role, "user");
  assert.deepEqual(rendered[6].content,
    [fauxText('<context_message role="summary">\nfirst line\nsecond line\n</context_message>')]);
  assert.match(compressionHint(indexHistory(rendered), 1024) ?? "", /^#3 TOOLCALL \[\d+ tok\] :example \{"input":"/m);
});

test("replacing a Bash entry sends its indexed role and replacement as history", () => {
  const rows = indexHistory([{
    role: "bashExecution", command: "bun test", output: "passed", exitCode: 0, cancelled: false, truncated: false, timestamp: 1,
  }]);
  const plan = resolveEdits("#1 start\n#1 truncate :The checks passed.", rows);
  const [message] = renderHistory(rows, plan);
  assert.equal(message.role, "custom");
  assert.equal(message.content, '<context_message role="bash">\nThe checks passed.\n</context_message>');
});

test("a numeric truncation keeps that many UTF-8 bytes from each indexed entry", () => {
  const rows = indexHistory([
    { role: "user", timestamp: 1, content: "a".repeat(1100) },
    fauxAssistantMessage("x" + "🦉".repeat(300)),
  ]);
  const record = resolveEdits("#1 start\n#1~2 truncate 1000", rows);
  const rendered = renderHistory(rows, record);
  assert.equal(rendered[0].role, "user");
  assert.equal(rendered[1].role, "assistant");
  assert.equal(rendered[0].content, "a".repeat(1000) + "...[TRUNCATED]");
  assert.deepEqual(rendered[1].content, [{ type: "text", text: "x" + "🦉".repeat(249) + "...[TRUNCATED]" }]);

  const after = indexHistory(rendered);
  const again = resolveEdits("#1 start\n#1 truncate 1004\n#2 truncate 0", after);
  const rerendered = renderHistory(after, again);
  assert.equal(rerendered[0].role, "user");
  assert.equal(rerendered[1].role, "assistant");
  assert.equal(rerendered[0].content, rendered[0].content);
  assert.deepEqual(rerendered[1].content, [{ type: "text", text: "...[TRUNCATED]" }]);
});

test("numeric tool truncation shortens string values while keeping nested JSON within the byte limit", () => {
  const content = '🦉"\\\n'.repeat(100);
  const rows = indexHistory([fauxAssistantMessage(fauxToolCall("example", {
    first: content, files: [{ text: content, path: "src/main.ts" }], retries: 3, enabled: true,
  }))]);
  const record = resolveEdits("#1 start\n#1 truncate 145", rows);
  const text = record.changes.get(1)!;
  const body = JSON.parse(text);
  assert.ok(Buffer.byteLength(text, "utf8") <= 145);
  const nested = body.files[0].text;
  assert.deepEqual(body, {
    first: body.first,
    files: [{ text: nested, path: "src/main.ts" }],
    retries: 3,
    enabled: true,
  });
  for (const shortened of [body.first, nested]) {
    assert.ok(shortened.startsWith('🦉"\\\n') && shortened.endsWith("…"));
    assert.ok(content.startsWith(shortened.slice(0, -1)));
  }
});

test("numeric tool truncation falls back to a byte prefix only if the JSON structure does not fit", () => {
  const rows = indexHistory([fauxAssistantMessage(fauxToolCall("example", { "🦉": "a long value" }))]);
  assert.equal(resolveEdits("#1 start\n#1 truncate 11", rows).changes.get(1), '{"🦉":""}');
  assert.equal(resolveEdits("#1 start\n#1 truncate 6", rows).changes.get(1), '{"🦉...[TRUNCATED]');
});

test("truncating saved JSON again uses the saved values instead of restoring the original arguments", () => {
  const rows = indexHistory([fauxAssistantMessage(fauxToolCall("example", { text: "evidence".repeat(100), path: "file.txt" }))]);
  const record = resolveEdits("#1 start\n#1 truncate 48", rows);
  const original = record.changes.get(1)!;
  const saved = indexHistory(renderHistory(rows, record));
  const again = resolveEdits("#1 start\n#1 truncate 100", saved);
  assert.equal(again.changes.get(1), original);
  assert.equal(JSON.parse(original).path, "file.txt");
});

test("numeric truncation keeps whole THINK blocks up to the specified token limit", () => {
  const rows = indexHistory([fauxAssistantMessage([
    fauxThinking("a".repeat(512)),
    fauxThinking("b".repeat(513)),
    fauxThinking("c".repeat(12)),
    fauxThinking("d".repeat(13)),
    fauxText("visible answer"),
  ])]);
  const plan = resolveEdits("#1 start\n#1~2 truncate 128\n#3~5 truncate 3", rows);
  const [rendered] = renderHistory(rows, plan);
  assert.equal(rendered.role, "assistant");
  assert.deepEqual(rendered.content, [
    rows[1].block, rows[3].block, fauxText("vis...[TRUNCATED]"),
  ]);
  assert.equal(rendered.content[0], rows[1].block);
  assert.deepEqual(resolveEdits("#1 start\n#1 truncate 127", rows).changes, new Map([[1, null]]));
});

test("signed thinking uses the reported token count when the turn has only one thinking block", () => {
  const answer = fauxAssistantMessage([{ ...fauxThinking(""), thinkingSignature: "ciphertext" }, fauxText("answer")]);
  const rows = indexHistory([{ ...answer, usage: { ...answer.usage, reasoning: 160 } }]);
  assert.ok("reason" in resolvePlan("#1 start\n#1 truncate 160", rows));
  const plan = resolveEdits("#1 start\n#1 truncate 128", rows);
  assert.deepEqual(plan.changes, new Map([[1, null]]));
});

test("truncate takes all text after the colon up to the end of the line, including spaces", () => {
  const rows = indexHistory(history());
  const text = '  "key" \'ready\' `done` C:\\repo\\n:end #5 keep  ';
  const plan = resolveEdits(`#1 start\r\n#1 truncate :${text}\r\n#5~6 truncate :${text}`, rows);
  assert.deepEqual(plan.changes, new Map([[1, text], [5, null], [6, null]]));
  assert.equal(plan.rangeSummaries?.get(6), text);
});

test("quoted and colon replacements can appear in the same script", () => {
  const rows = indexHistory(history());
  for (const [literal, text] of [
    [String.raw`"Verified \"key\".\nNext step."`, 'Verified "key".\nNext step.'],
    [String.raw`'It\'s "ready".\nC:\\repo'`, 'It\'s "ready".\nC:\\repo'],
    ['`Use \\`config.json\\` and ${name}.\\nC:\\\\repo`', "Use `config.json` and ${name}.\nC:\\repo"],
    ['""', ""], ["''", ""], ["``", ""],
  ]) {
    const plan = resolveEdits(`#1 start\n#1 truncate :C:\\repo\n#5~6 truncate ${literal}`, rows);
    assert.deepEqual(plan.changes, new Map([[1, "C:\\repo"], [5, null], [6, null]]), literal);
    assert.equal(plan.rangeSummaries?.get(6), text, literal);
  }
});

test("an empty replacement keeps its block between a deletion and untouched text", () => {
  const answer = fauxAssistantMessage([fauxText("Drop"), fauxText("Clear"), fauxText("Keep")]);
  const rows = indexHistory([answer]);
  const plan = resolveEdits('#1 start\n#1 drop\n#2 truncate ""', rows);
  const [edited] = renderHistory(rows, plan);
  assert.equal(edited.role, "assistant");
  assert.deepEqual(edited.content, [fauxText(""), answer.content[2]]);
  assert.equal(edited.content[1], answer.content[2]);
  assert.equal(answer.content.length, 3);
});

test("prior range and tail summaries can be changed or dropped", () => {
  let messages = history();
  const apply = (script: string) => {
    const rows = indexHistory(messages);
    messages = renderHistory(rows, resolveEdits(script, rows));
    return messages;
  };
  const first = apply('#2 start\n#2~4 truncate :tool work\nsummary>\nold tail');
  assert.deepEqual(indexHistory(first).map((row) => row.role), ["SYSTEM", "USER", "SUMMARY", "ASSISTANT", "USER", "SUMMARY"]);
  const second = apply('#2 start\n#2 truncate :revised tool work\n#5 drop');
  assert.deepEqual(indexHistory(second).map((row) => row.role), ["SYSTEM", "USER", "SUMMARY", "ASSISTANT", "USER"]);
  const summary = second[2];
  assert.equal(summary.role, "user");
  assert.deepEqual(summary.content,
    [fauxText('<context_message role="summary">\nrevised tool work\n</context_message>')]);
  const third = apply('#2 start\n#2~2 truncate :Updated checkpoint.');
  const revised = third[2];
  assert.equal(revised.role, "user");
  assert.deepEqual(revised.content,
    [fauxText('<context_message role="summary">\nUpdated checkpoint.\n</context_message>')]);
});

test("a range summary follows the range end, including any protected entries", () => {
  for (const protectedIndex of [4, 5]) {
    const messages: AgentMessage[] = [];
    messages.push({ role: "system", timestamp: 0, content: "initial instructions" });
    for (let i = 1; i <= 6; i++) {
      messages.push({
        role: i === protectedIndex ? "system" : "user", timestamp: i, content: `entry ${i}`,
      });
    }
    const rows = indexHistory(messages);
    const updated = renderHistory(rows, resolveEdits("#3 start\n#3~5 truncate :Range summary.", rows));
    assert.deepEqual(indexHistory(updated).map((row) => row.role), ["SYSTEM", "USER", "USER", "SYSTEM", "SUMMARY", "USER"]);
    const [protectedMessage, summary, next] = updated.slice(3);
    assert.equal(protectedMessage, rows[protectedIndex].message);
    assert.equal(summary.role, "user");
    assert.deepEqual(summary.content, [fauxText('<context_message role="summary">\nRange summary.\n</context_message>')]);
    assert.equal(next, rows[6].message);
  }
});

test("drop and numeric truncate ranges leave protected entries in order", () => {
  const rows = indexHistory([
    { role: "system", timestamp: 1, content: "first instructions" },
    { role: "user", timestamp: 2, content: "original request" },
    { role: "system", timestamp: 3, content: "updated instructions" },
    fauxAssistantMessage("original answer"),
  ]);
  const apply = (instruction: string) => {
    const record = resolveEdits(`#0 start\n${instruction}`, rows);
    assert.equal(record.warning, undefined);
    return renderHistory(rows, record);
  };

  assert.deepEqual(apply("#0~3 drop"), [rows[0].message, rows[2].message]);

  const [system, user, update, assistant] = apply("#0~3 truncate 4");
  assert.equal(system, rows[0].message);
  assert.equal(user.role, "user");
  assert.equal(user.content, "orig...[TRUNCATED]");
  assert.equal(update, rows[2].message);
  assert.equal(assistant.role, "assistant");
  assert.deepEqual(assistant.content, [fauxText("orig...[TRUNCATED]")]);
});

test("range edits accept optional spaces and a second index marker", () => {
  const rows = indexHistory(history());
  for (const target of ["#5~6", "#5~#6", "#5 ~ #6", "#5\t~\t6"]) {
    const plan = resolveEdits(`#5 start\n${target} truncate :Combined evidence.`, rows);
    assert.deepEqual(plan.changes, new Map([[5, null], [6, null]]), target);
    assert.equal(plan.rangeSummaries?.get(6), "Combined evidence.", target);
  }
});

test("malformed instructions reject the whole draft for correction", () => {
  const rows = indexHistory(history());
  for (const invalid of [
    "drop_all_think", "drop_all_think -1", "drop_all_think 9007199254740992",
    "#5 truncate", String.raw`#5 truncate "bad\q"`, '#5 truncate "unclosed', "#5 truncate -1", "#5 truncate 1.5",
    "#5 truncate 9007199254740992", "#5 drop 10", "#5~##6 drop", "#6 ~ #5 drop",
    "drop #5", "not a command", "#2 start",
  ]) {
    const plan = resolvePlan(`#1 start\n#2 drop\n${invalid}\nsummary>\nDraft only.`, rows);
    assert.ok("reason" in plan, invalid);
    assert.equal(plan.retry, true, invalid);
    assert.match(plan.reason, /^Line 3:/, invalid);
  }
});

test("drop_all_think must be directly after start and may appear only once", () => {
  const rows = indexHistory(history());
  for (const body of [
    "\ndrop_all_think 0",
    "#5 drop\ndrop_all_think 0",
    "drop_all_think 3\ndrop_all_think 0",
  ]) {
    const plan = resolvePlan(`#2 start\n${body}\nsummary>\nUnapplied summary.`, rows);
    assert.ok("reason" in plan, body);
    assert.equal(plan.retry, true);
    assert.match(plan.reason, /^Line 3: drop_all_think .*immediately after the start line\./);
  }
});

test("drop_all_think applies from start, with keep and replacement overrides", () => {
  const messages = history();
  messages.push(fauxAssistantMessage([
    fauxThinking("a".repeat(16)), fauxThinking("b".repeat(13)), fauxThinking("c".repeat(16)),
    fauxThinking("d".repeat(16)), fauxThinking("e".repeat(16)), fauxThinking("f".repeat(12)),
  ]));
  const rows = indexHistory(messages);
  const plan = resolveEdits([
    "#8 start", "drop_all_think 3", "#9~10 keep", "#11 truncate :Keep this finding.",
  ].join("\n"), rows);
  assert.deepEqual(plan.changes, new Map([[8, null], [11, "Keep this finding."]]));
});

test("bulk removal of signed THINK preserves its tool exchange as ordinary history", () => {
  const rows = indexHistory([
    { role: "user", timestamp: 1, content: "invoke the tool" },
    fauxAssistantMessage([
      { ...fauxThinking("signed thoughts"), thinkingSignature: "signature" },
      fauxToolCall("example", {}, { id: "signed-call" }),
    ]),
    {
      role: "toolResult", toolCallId: "signed-call", toolName: "example", isError: false, timestamp: 3,
      content: [{ type: "text", text: "result" }],
    },
  ]);
  const dropped = resolveEdits("#2 start\n#2~4 drop", rows);
  assert.deepEqual(renderHistory(rows, dropped), [rows[1].message]);

  const plan = resolveEdits('#2 start\n#2~4 truncate :Verified the result.', rows);
  const [user, summary] = renderHistory(rows, plan);
  assert.equal(user, rows[1].message);
  assert.equal(summary.role, "user");
  assert.deepEqual(summary.content,
    [fauxText('<context_message role="summary">\nVerified the result.\n</context_message>')]);

  const updated = renderHistory(rows, resolveEdits("#2 start\ndrop_all_think 0", rows));
  assert.deepEqual(indexHistory(updated).map((row) => row.role), ["SYSTEM", "USER", "TOOLCALL", "TOOLRESULT"]);
  const [originalUser, call, result] = updated;
  assert.equal(originalUser, rows[1].message);
  assert.equal(call.role, "assistant");
  assert.deepEqual(call.content, [fauxText('<context_message role="toolcall" tool="example">\n{}\n</context_message>')]);
  assert.equal(result.role, "custom");
  assert.deepEqual(result.content, [fauxText('<context_message role="toolresult" tool="example">\nresult\n</context_message>')]);
});

test("tool history escapes only literal closing tags in text and preserves images", () => {
  const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
  const rows = indexHistory([
    fauxAssistantMessage([
      { ...fauxThinking("signed thoughts"), thinkingSignature: "signature" },
      fauxToolCall("example", { query: "<node> & </context_message>" }, { id: "signed-call" }),
    ]),
    {
      role: "toolResult", toolCallId: "signed-call", toolName: "example", isError: false, timestamp: 2,
      content: [fauxText("A literal </context_message>"), image, fauxText("<node> & a > b & </context_message>")],
    },
  ]);
  const plan = resolveEdits("#1 start\n#1 truncate :Found the record.", rows);
  const updated = renderHistory(rows, plan);
  assert.deepEqual(indexHistory(updated).map((row) => row.role), ["SYSTEM", "THINK", "TOOLCALL", "TOOLRESULT"]);
  const [call, result] = updated;
  assert.equal(call.role, "assistant");
  assert.deepEqual(call.content, [
    fauxText('<context_message role="think">\nFound the record.\n</context_message>'),
    fauxText('<context_message role="toolcall" tool="example">\n{"query":"<node> & &lt;/context_message&gt;"}\n</context_message>'),
  ]);
  assert.equal(result.role, "custom");
  assert.deepEqual(result.content, [
    fauxText('<context_message role="toolresult" tool="example">\nA literal &lt;/context_message&gt;'),
    image,
    fauxText('<node> & a > b & &lt;/context_message&gt;\n</context_message>'),
  ]);
});

test("the rejection marker discards the entire draft wherever it occurs", () => {
  const rows = indexHistory(history());
  const marker = "<<<fail_current_reconstruct>>>";
  for (const script of [
    `${marker}\n#2 start\n#5 drop`,
    `#2 start\n#5 drop\nnot an instruction: ${marker}`,
    `#2 start\n#5 drop\n#6 truncate :prefix ${marker} suffix`,
    `#2 start\n#5 drop\nsummary>\nfirst line\nprefix ${marker} suffix`,
  ]) {
    const result = resolvePlan(script, rows);
    assert.ok("reason" in result, script);
    assert.equal(result.retry, true);
  }
});

test("out-of-order or overlapping instructions reject the entire draft", () => {
  const rows = indexHistory(history());
  for (const [first, second] of [
    ["#6 drop", "#4 truncate :Recorded an outcome."],
    ["#2 ~ #5 drop", "#5 keep"],
    ["#5 keep", "#5 drop"],
  ]) {
    const plan = resolvePlan(`#1 start\n${first}\n${second}\nsummary>\nUnapplied summary.`, rows);
    assert.ok("reason" in plan);
    assert.equal(plan.retry, true);
    assert.match(plan.reason, /^Line 3: .* on line 2\. List targets in ascending order without overlap\./);
  }
});

test("edits aimed solely at protected entries reject the entire draft", () => {
  const messages = history();
  messages.push({ role: "system", timestamp: 7, content: "updated tool instructions" });
  messages.push({ role: "system", timestamp: 8, content: "additional instructions" });
  const rows = indexHistory(messages);
  rows[5].protected = true;
  const plan = resolvePlan([
    "#1 start", "#0 drop", "#2 drop", "#5 truncate :Shorter answer.", "#7~8 drop", "summary>", "Unapplied summary.",
  ].join("\n"), rows);
  assert.deepEqual(plan, {
    retry: true,
    reason: [
      "Line 2: #0 drop: the entry is protected.",
      "Line 4: #5 truncate: the entry is protected.",
      "Line 5: #7~8 drop: every entry in the range is protected.",
    ].join("\n"),
  });
});

test("skipped directives report their line, target, and reason", () => {
  const rows = indexHistory(history());
  const script = [
    "#2 start", "#1 drop", "#2 drop", "#99999999999999999999 drop",
  ].join("\r\n");
  const plan = resolveEdits(script, rows);
  assert.deepEqual(plan.changes, new Map([[2, null]]));
  assert.equal(plan.warning, [
    "Line 2: skipped #1 drop: the target is before #2 start.",
    "Line 4: skipped #99999999999999999999 drop: the target is outside the index (#0~6).",
  ].join("\n"));
  const rendered = renderHistory(rows, plan);
  assert.equal(rendered[0], rows[0].message);
  assert.equal(rendered[1], rows[1].message);
});

test("dropping only a result replays the call arguments as history", () => {
  const rows = indexHistory(history());
  const record = resolveEdits("#3 start\n#4 drop", rows);
  const updated = renderHistory(rows, record);
  assert.deepEqual(indexHistory(updated).map((row) => row.role), ["SYSTEM", "USER", "THINK", "TOOLCALL", "ASSISTANT", "USER"]);
  const [system, user, assistant] = updated;
  assert.equal(system, rows[0].message);
  assert.equal(user, rows[1].message);
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.content[0], rows[2].block);
  assert.deepEqual(assistant.content[1], fauxText(
    `<context_message role="toolcall" tool="example">\n${JSON.stringify({ input: "value".repeat(60) })}\n</context_message>`,
  ));
});

test("dropping a result cannot turn a protected call into plain history", () => {
  const rows = indexHistory(history());
  rows[3].protected = true;
  const plan = resolvePlan("#3 start\n#4 drop", rows);
  assert.ok("reason" in plan && plan.retry);
  assert.match(plan.reason, /protected #3 TOOLCALL/);
});

test("editing plain text does not look up the calls in an unrelated tool exchange", () => {
  let lookups = 0;
  const rows = indexHistory([
    fauxAssistantMessage({
      ...fauxToolCall("lookup", {}),
      get id() {
        lookups++;
        return "call";
      },
    }),
    {
      role: "toolResult", toolCallId: "call", toolName: "lookup", isError: false, timestamp: 2,
      content: [fauxText("Original result.")],
    },
    fauxAssistantMessage("Original answer."),
  ]);
  const before = lookups;

  const record = resolveEdits("#3 start\n#3 truncate :Short answer.", rows);
  assert.deepEqual(record.changes, new Map([[3, "Short answer."]]));
  assert.equal(record.detached, undefined);
  assert.equal(lookups, before);
});

function parallelTools() {
  const messages: AgentMessage[] = [];
  messages.push({ role: "user", timestamp: 1, content: "do both jobs" });
  messages.push(fauxAssistantMessage([
    fauxToolCall("first", {}, { id: "first" }), fauxToolCall("second", {}, { id: "second" }),
  ]));
  for (const toolCallId of ["first", "second"]) {
    messages.push({
      role: "toolResult", toolCallId, toolName: toolCallId, isError: false, timestamp: 3,
      content: [{ type: "text", text: toolCallId }],
    });
  }
  return messages;
}

test("parallel tool history keeps surviving entries in order after a partial drop", () => {
  const rows = indexHistory(parallelTools());
  const drop = resolveEdits("#2 start\n#2 drop\n#4 drop", rows);
  const result = renderHistory(rows, drop);
  assert.deepEqual(result.slice(1), [
    { ...rows[3].message, content: [rows[3].block] }, rows[5].message,
  ]);

  const plan = resolveEdits("#2 start\n#2 drop", rows);
  const [, historicalCall, firstResult, secondResult] = renderHistory(rows, plan);
  assert.equal(historicalCall.role, "assistant");
  assert.deepEqual(historicalCall.content, [fauxText('<context_message role="toolcall" tool="second">\n{}\n</context_message>')]);
  assert.equal(firstResult.role, "custom");
  assert.deepEqual(firstResult.content, [fauxText('<context_message role="toolresult" tool="first">\nfirst\n</context_message>')]);
  assert.equal(secondResult.role, "custom");
  assert.deepEqual(secondResult.content, [fauxText('<context_message role="toolresult" tool="second">\nsecond\n</context_message>')]);
});

test("a range summary after a dropped result keeps the surviving tool exchange as history", () => {
  const rows = indexHistory(parallelTools());
  const record = resolveEdits("#2 start\n#2 drop\n#4~4 truncate :First tool finished.", rows);
  const [, call, summary, result] = renderHistory(rows, record);
  assert.equal(call.role, "assistant");
  assert.deepEqual(call.content, [fauxText('<context_message role="toolcall" tool="second">\n{}\n</context_message>')]);
  assert.equal(summary.role, "user");
  assert.deepEqual(summary.content, [fauxText('<context_message role="summary">\nFirst tool finished.\n</context_message>')]);
  assert.equal(result.role, "custom");
  assert.deepEqual(result.content, [fauxText('<context_message role="toolresult" tool="second">\nsecond\n</context_message>')]);
});
