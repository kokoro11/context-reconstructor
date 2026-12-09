/** Verify unknown context usage and its recovery in Pi's native footer. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { calculateContextTokens, FooterComponent, initTheme, type AgentSession } from "@earendil-works/pi-coding-agent";
import { RECORD_TYPE } from "../extensions/context-reconstructor/history.ts";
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

test("manual reconstruction shows unknown context usage without rebuilding history", async () => {
  const { session, manager, faux, errors } = await fixture(false);
  try {
    const footer = footerView(session);
    const next = fauxAssistantMessage("New reply. ".repeat(40));
    faux.setResponses([
      fauxAssistantMessage(LONG_ANSWER),
      fauxAssistantMessage("#2 start\n#2 truncate :Short evidence."),
      fauxAssistantMessage("", { stopReason: "aborted" }),
      next,
    ]);
    await session.prompt("First question.");
    assert.match(footer(), /\d+\.\d%\/8\.2k/);
    await session.prompt("/reconstruct");

    const buildProjection = manager.buildSessionProjection;
    const line = (() => {
      manager.buildSessionProjection = () => assert.fail("Unknown usage needs no history projection");
      try {
        return footer();
      } finally {
        manager.buildSessionProjection = buildProjection;
      }
    })();
    assert.match(line, /\?\/8\.2k/);
    assert.match(line, /\(main\)[\s\S]*↓[\s\S]*editor[\s\S]*Other extension status/);

    await session.prompt("Try to continue.");
    assert.match(footer(), /\?\/8\.2k/);

    await session.prompt("Continue.");
    const reply = manager.getLeafEntry();
    assert.ok(reply?.type === "message" && reply.message.role === "assistant");
    const current = footer();
    assert.ok(current.includes(displayPercent(calculateContextTokens(reply.message.usage))), current);
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});

test("the footer shows unknown usage after automatic reconstruction only on its branch", async () => {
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
    assert.match(footer(), /\?\/8\.2k/);

    await session.navigateTree(checkpoint.parentId);
    assert.match(footer(), /\d+\.\d%\/8\.2k/);

    await session.navigateTree(checkpoint.id);
    assert.match(footer(), /\?\/8\.2k/);
    assert.deepEqual(errors, []);
  } finally {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});
