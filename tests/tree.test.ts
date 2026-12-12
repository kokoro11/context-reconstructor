/** Exercise reconstruction checkpoints through Pi's native tree and navigation. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { initTheme, InteractiveMode, sessionEntryToContextMessages, type TreeSelectorComponent } from "@earendil-works/pi-coding-agent";
import { readCheckpoint } from "../extensions/context-reconstructor/checkpoint.ts";
import { answerText, fixture, userText } from "./fixture.ts";

const treeSettings = { branchSummary: { reserveTokens: 2048 } };

function treeView({ session, manager }: Awaited<ReturnType<typeof fixture>>) {
  initTheme("dark");
  let selector!: TreeSelectorComponent;
  const view = {
    session,
    sessionManager: manager,
    settingsManager: { getTreeFilterMode: () => "default", getBranchSummarySkipPrompt: () => false },
    ui: { terminal: { rows: 30 }, requestRender() {} },
    defaultEditor: {},
    chatContainer: { clear() {} },
    renderInitialMessages() {},
    showStatus() {},
    showError(message: string) { throw new Error(message); },
    flushCompactionQueue() {},
    showSelector(create: (done: () => void) => { component: TreeSelectorComponent }) {
      selector = create(() => {}).component;
    },
    async showExtensionSelector(question: string, options: string[]) {
      assert.equal(question, "Summarize branch?");
      assert.deepEqual(options, ["No summary", "Summarize", "Summarize with custom prompt"]);
      return options[0];
    },
  };
  return (entryId?: string) => {
    Reflect.get(InteractiveMode.prototype, "showTreeSelector").call(view, entryId);
    return selector;
  };
}

test("the default tree shows the reconstruction checkpoint and selection restores the history at that point", async () => {
  const state = await fixture(false);
  const { session, manager, faux, errors } = state;
  try {
    const openTree = treeView(state);
    const outgoing: TranscriptContext[] = [];
    const reply = (context: TranscriptContext) => {
      outgoing.push(context);
      return fauxAssistantMessage("Continued.");
    };
    const original = "Original evidence. ".repeat(60).trimEnd();
    faux.setResponses([
      fauxAssistantMessage(original),
      fauxAssistantMessage("#2 start\n#2 truncate :Edited evidence.\nsummary>\nCarry this fact."),
      reply, reply,
    ]);
    await session.prompt("First question.");
    const before = manager.getLeafId()!;
    await session.prompt("/reconstruct");
    const entry = manager.getLeafEntry();
    assert.ok(entry?.type === "compaction");
    const checkpoint = entry.id;
    const entries = manager.getEntries().slice();
    const getTree = manager.getTree;
    const initial = openTree();
    const screen = stripVTControlCharacters(initial.render(120).join("\n"));
    const stats = readCheckpoint(entry)?.result;
    assert.ok(stats && stats.tokensBefore !== null);
    assert.match(screen, /Original evidence\.[\s\S]*\[reconstruct\]/);
    assert.ok(screen.includes(`${stats.tokensBefore.toLocaleString()} → ${stats.tokensAfter.toLocaleString()} tokens`));
    assert.doesNotMatch(screen, /context-reconstructor:notice|Carry this fact/);
    assert.equal(initial.getTreeList().getSelectedNode()?.entry.id, checkpoint);
    assert.equal(manager.getTree, getTree);
    assert.deepEqual(manager.getEntries(), entries);
    const summary = sessionEntryToContextMessages(entry).find((message) => message.role === "compactionSummary");
    assert.ok(summary);
    const addMessage = Reflect.get(InteractiveMode.prototype, "addMessageToChat");
    const cards: string[] = [];
    const transcript = {
      sessionManager: manager,
      addCustomEntryToChat(card: Parameters<typeof state.renderEntry>[0]) {
        cards.push(state.renderEntry(card, true, 2048)!);
      },
    };
    addMessage.call(transcript, summary);
    addMessage.call(transcript, summary, { messageId: checkpoint });
    assert.equal(cards.length, 2);
    assert.equal(cards[0], cards[1]);
    assert.match(cards[0], /\[reconstruct\] Context reconstructed:[\s\S]*#2 truncate :Edited evidence\./);

    const select = async (entryId: string) => {
      const list = openTree(entryId).getTreeList();
      const selected = list.getSelectedNode();
      assert.equal(selected?.entry.id, entryId);
      await list.onSelect!(selected.entry.id);
      assert.equal(manager.getLeafId(), entryId);
    };
    await select(before);
    await session.prompt("Continue without edits.");
    await select(checkpoint);
    await session.prompt("Continue after reconstruction.");
    assert.equal(answerText(outgoing[0]), original);
    assert.doesNotMatch(userText(outgoing[0]), /Carry this fact/);
    assert.equal(answerText(outgoing[1]), "Edited evidence.");
    assert.match(userText(outgoing[1]), /<context_message role="summary">\nCarry this fact\./);
    assert.doesNotMatch(userText(outgoing[1]), /Continue without edits/);
    assert.equal(faux.getPendingResponseCount(), 0);

    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    assert.doesNotMatch(openTree().render(120).join("\n"), /\[reconstruct\]:/);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("the native branch summarizer still receives the original departing messages", async () => {
  const { session, manager, faux, errors } = await fixture(false, undefined, treeSettings);
  try {
    let summaryInput = "";
    faux.setResponses([
      fauxAssistantMessage("Shared answer."),
      fauxAssistantMessage("Target answer."),
      fauxAssistantMessage("Unedited source answer. " + "Extra branch history. ".repeat(20)),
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
    const source = manager.getLeafId()!;

    const { summaryEntry, cancelled } = await session.navigateTree(target, {
      summarize: true, customInstructions: "Focus on the source question.", label: "handoff",
    });
    assert.equal(cancelled, false);
    assert.ok(summaryEntry);
    assert.equal(summaryEntry.parentId, target);
    assert.equal(summaryEntry.fromId, source);
    assert.equal(manager.getLabel(summaryEntry.id), "handoff");
    assert.ok(summaryEntry.usage);
    assert.match(summaryInput, /\[User\]: Source question\./);
    assert.match(summaryInput, /\[Assistant\]: Unedited source answer\./);
    assert.match(summaryInput, /Additional focus: Focus on the source question\./);
    assert.doesNotMatch(summaryInput, /Source checkpoint|shared answer|target answer/i);
    assert.match(summaryEntry.summary, /Saved branch handoff\./);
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
