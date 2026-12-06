/** Exercise Pi's tree navigation with reconstructed history and persisted summaries. */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { answerText, fixture, userText } from "./fixture.ts";

const treeSettings = { branchSummary: { reserveTokens: 2048 } };

test("tree summarizes only the reconstructed departing branch and saves a native summary", async () => {
  const { session, manager, faux, errors } = await fixture(false, undefined, treeSettings);
  let source: string;
  try {
    let summaryInput = "";
    faux.setResponses([
      fauxAssistantMessage("Shared answer."),
      fauxAssistantMessage("Target answer."),
      fauxAssistantMessage("Unedited source answer."),
      fauxAssistantMessage("#1 start\n#2 truncate :Edited shared answer.\n#4 truncate :Edited source answer.\nsummary>\nSource checkpoint."),
      (context) => {
        summaryInput = userText(context);
        return fauxAssistantMessage("Saved branch handoff.");
      },
    ]);
    await session.prompt("Shared question.");
    const common = manager.getLeafId()!;
    await session.prompt("Target question.");
    const target = manager.getLeafId()!;
    await session.navigateTree(common);
    await session.prompt("Source question.");
    await session.prompt("/reconstruct");
    source = manager.getLeafId()!;

    const { summaryEntry, cancelled } = await session.navigateTree(target, {
      summarize: true, customInstructions: "Focus on the source checkpoint.", label: "handoff",
    });
    assert.equal(cancelled, false);
    assert.ok(summaryEntry);
    assert.equal(summaryEntry.parentId, target);
    assert.equal(summaryEntry.fromId, source);
    assert.equal(manager.getLabel(summaryEntry.id), "handoff");
    assert.ok(summaryEntry.usage);
    assert.match(summaryInput, /\[User\]: Source question\./);
    assert.match(summaryInput, /\[Assistant\]: Edited source answer\./);
    assert.match(summaryInput, /<context_summary_message role="summary">\nSource checkpoint\./);
    assert.match(summaryInput, /Additional focus: Focus on the source checkpoint\./);
    assert.doesNotMatch(summaryInput, /Unedited source answer|shared answer|target answer/i);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }

  const reopened = SessionManager.open(manager.getSessionFile()!, join(manager.getCwd(), "sessions"));
  const restored = await fixture(false, reopened);
  try {
    const outgoing: TranscriptContext[] = [];
    const reply = (context: TranscriptContext) => {
      outgoing.push(context);
      return fauxAssistantMessage("Continued.");
    };
    restored.faux.setResponses([
      reply,
      (context) => {
        assert.match(userText(context), /^#5 SUMMARY .*Saved branch handoff\./m);
        return fauxAssistantMessage("#5 start\n#5 drop");
      },
      reply, reply,
    ]);
    await restored.session.prompt("Continue on the target.");
    await restored.session.prompt("/reconstruct");
    await restored.session.prompt("Continue without the handoff.");
    await restored.session.navigateTree(source);
    await restored.session.prompt("Continue on the source.");
    assert.equal(answerText(outgoing[0]), "Shared answer.\nTarget answer.");
    assert.match(userText(outgoing[0]), /<summary>\n[\s\S]*Saved branch handoff\.<\/summary>/);
    assert.doesNotMatch(userText(outgoing[0]), /Source checkpoint|Source question/);
    assert.doesNotMatch(userText(outgoing[1]), /Saved branch handoff/);
    assert.equal(answerText(outgoing[2]), "Edited shared answer.\nEdited source answer.");
    assert.match(userText(outgoing[2]), /Source checkpoint\./);
    assert.doesNotMatch(userText(outgoing[2]), /Saved branch handoff|Target question/);
    assert.equal(restored.faux.getPendingResponseCount(), 0);
    assert.deepEqual(restored.errors, []);
  } finally {
    restored.session.dispose();
  }
});

test("tree skips the summary if the departing context was all dropped", async () => {
  const { session, manager, faux, errors } = await fixture(false, undefined, treeSettings);
  try {
    faux.setResponses([
      fauxAssistantMessage("Checkpoint."),
      fauxAssistantMessage("Discarded answer."),
      fauxAssistantMessage("#3 start\n#3~4 drop"),
      fauxAssistantMessage("Unexpected summary request."),
    ]);
    await session.prompt("Earlier question.");
    const target = manager.getLeafId()!;
    await session.prompt("Discarded question.");
    await session.prompt("/reconstruct");
    const source = manager.getLeafId()!;
    const result = await session.navigateTree(target, { summarize: true, label: "checkpoint" });

    assert.equal(result.cancelled, false);
    assert.equal(result.summaryEntry, undefined);
    const leaf = manager.getLeafEntry();
    assert.equal(leaf?.parentId, target);
    assert.equal(leaf?.type, "label");
    assert.equal(manager.getLabel(target), "checkpoint");
    assert.equal(faux.getPendingResponseCount(), 1);
    assert.ok(manager.getBranch(source).some((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE));
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("aborted and failed tree summaries leave the departing branch selected", async () => {
  const { session, manager, faux, errors } = await fixture(false, undefined, treeSettings);
  try {
    faux.setResponses([
      fauxAssistantMessage("Checkpoint."),
      fauxAssistantMessage("Source answer."),
      fauxAssistantMessage("#4 start\n#4 truncate :Edited source."),
    ]);
    await session.prompt("Earlier question.");
    const target = manager.getLeafId()!;
    await session.prompt("Source question.");
    await session.prompt("/reconstruct");
    const source = manager.getLeafId();
    const entries = manager.getEntries().slice();

    faux.setResponses([() => {
      session.abortBranchSummary();
      return fauxAssistantMessage("Cancelled handoff.");
    }]);
    assert.deepEqual(await session.navigateTree(target, { summarize: true }), { cancelled: true, aborted: true });
    assert.equal(manager.getLeafId(), source);

    faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Scripted summary failure." })]);
    await assert.rejects(session.navigateTree(target, { summarize: true }), /Scripted summary failure/);
    assert.equal(manager.getLeafId(), source);
    assert.deepEqual(manager.getEntries(), entries);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
