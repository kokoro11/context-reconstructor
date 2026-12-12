/** Verify unknown context usage and its recovery in Pi's native footer. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { FooterComponent, initTheme, type AgentSession } from "@earendil-works/pi-coding-agent";
import { readCheckpoint } from "../extensions/context-reconstructor/checkpoint.ts";
import { fixture, LONG_ANSWER } from "./fixture.ts";

function footerView(session: AgentSession) {
  initTheme("dark");
  const footer = new FooterComponent(session, {
    getAvailableProviderCount: () => 1,
    getExtensionStatuses: () => new Map(),
    getGitBranch: () => "main",
    onBranchChange: () => () => {},
  });
  return () => stripVTControlCharacters(footer.render(132).join("\n"));
}

test("Pi shows unknown context usage after manual reconstruction", async (t) => {
  const { session, faux } = await fixture(t, false);
  const footer = footerView(session);
  faux.setResponses([
    fauxAssistantMessage(LONG_ANSWER),
    fauxAssistantMessage("#2 start\n#2 truncate :Short evidence."),
    fauxAssistantMessage("", { stopReason: "aborted" }),
    fauxAssistantMessage("New reply."),
  ]);
  await session.prompt("First question.");
  assert.match(footer(), /\d+\.\d%\/8\.2k/);
  await session.prompt("/reconstruct");

  assert.match(footer(), /\?\/8\.2k/);

  await session.prompt("Try to continue.");
  assert.match(footer(), /\?\/8\.2k/);

  await session.prompt("Continue.");
  assert.match(footer(), /\d+\.\d%\/8\.2k/);
});

test("the footer shows unknown usage after automatic reconstruction only on its branch", async (t) => {
  const { session, manager, faux } = await fixture(t, true);
  const footer = footerView(session);
  faux.setResponses([
    fauxAssistantMessage(LONG_ANSWER),
    fauxAssistantMessage("#2 start\n#2 truncate :Short evidence."),
    fauxAssistantMessage("Next reply."),
  ]);
  await session.prompt("First question.");
  await session.prompt("Continue.");
  const checkpoint = manager.getBranch().find(readCheckpoint);
  assert.ok(checkpoint?.parentId);
  assert.match(footer(), /\d+\.\d%\/8\.2k/);

  await session.navigateTree(checkpoint.parentId);
  assert.match(footer(), /\d+\.\d%\/8\.2k/);

  await session.navigateTree(checkpoint.id);
  assert.match(footer(), /\?\/8\.2k/);
});
