/** Verify the saved estimate and later model usage in Pi's native footer. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { calculateContextTokens, FooterComponent, initTheme, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readRecord, RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
import { fixture, LONG_ANSWER } from "./fixture.ts";

function footerView(session: AgentSession) {
  initTheme("dark");
  const footer = new FooterComponent(session, {
    getAvailableProviderCount: () => 1,
    getExtensionStatuses: () => new Map([["other", "Other extension status"]]),
    getGitBranch: () => "main",
    onBranchChange: () => () => {},
  });
  return () => stripVTControlCharacters(footer.render(132).join("\n"));
}

function displayPercent(tokens: number): string {
  return `${(tokens / 8192 * 100).toFixed(1)}%/8.2k`;
}

test("manual reconstruction updates the native footer without rebuilding history", async () => {
  const { session, manager, faux, errors } = await fixture(false);
  try {
    const footer = footerView(session);
    const original = fauxAssistantMessage(LONG_ANSWER);
    const next = fauxAssistantMessage("New reply. ".repeat(40));
    faux.setResponses([original, fauxAssistantMessage("#2 start\n#2 truncate :Short evidence."), next]);
    await session.prompt("First question.");
    const before = footer();
    await session.prompt("/reconstruct");
    const entry = manager.getLeafEntry();
    assert.ok(entry?.type === "custom" && entry.customType === RECORD_TYPE);
    const stats = readRecord(entry.data)?.stats;
    assert.ok(stats && stats.tokensBefore !== null);
    assert.ok(before.includes(displayPercent(stats.tokensBefore)), before);

    const buildProjection = manager.buildSessionProjection;
    const line = (() => {
      manager.buildSessionProjection = () => assert.fail("The saved estimate needs no history projection");
      try {
        return footer();
      } finally {
        manager.buildSessionProjection = buildProjection;
      }
    })();
    assert.ok(line.includes(displayPercent(stats.tokensAfter)), line);
    assert.match(line, /\(main\)[\s\S]*↓[\s\S]*editor[\s\S]*Other extension status/);

    await session.prompt("Continue.");
    const reply = manager.getLeafEntry();
    assert.ok(reply?.type === "message" && reply.message.role === "assistant");
    const current = footer();
    assert.ok(current.includes(displayPercent(calculateContextTokens(reply.message.usage))), current);
    assert.ok(!current.includes(displayPercent(stats.tokensAfter)), current);
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});

test("the footer uses the automatic reconstruction estimate only on its branch", async () => {
  const { session, manager, faux, errors } = await fixture(true);
  try {
    const footer = footerView(session);
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      fauxAssistantMessage("#2 start\n#2 truncate :Short evidence."),
    ]);
    await session.prompt("First question.");
    const checkpoint = manager.getLeafEntry();
    assert.ok(checkpoint?.type === "custom" && checkpoint.customType === RECORD_TYPE && checkpoint.parentId);
    const stats = readRecord(checkpoint.data)?.stats;
    assert.ok(stats && stats.tokensBefore !== null);
    const after = displayPercent(stats.tokensAfter);
    const before = displayPercent(stats.tokensBefore);
    assert.ok(footer().includes(after));

    await session.navigateTree(checkpoint.parentId);
    assert.ok(footer().includes(before));

    await session.navigateTree(checkpoint.id);
    assert.ok(footer().includes(after));
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});
