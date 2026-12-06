/** Let the current model fetch a branch-local index and submit an Edit-Script against it. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { RecordData, Row } from "./history.ts";
import { resolvePlan } from "./plan.ts";
import { compressionHint, MAX_PLAN_ATTEMPTS } from "./planner.ts";
import { freeformInput, RECONSTRUCT_TOOL } from "./tool-input.ts";

const MAX_INDEX_CHARS = 12_000;

function result(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

export function registerToolMode(pi: ExtensionAPI, save: (record: RecordData, script: string) => void) {
  let visibleRows: Row[] | undefined;
  let user: string | undefined;
  let model: ExtensionContext["model"];
  let snapshot: { hint: string; rows: Row[]; attempts: number } | undefined;

  // Capture the history offered to the model, before the model's own tool
  // call is appended. A new user message, branch, or model invalidates a draft.
  function setRequest(rows?: Row[], nextModel?: ExtensionContext["model"]) {
    const latestUser = rows?.findLast((row) => row.role === "USER")?.key;
    if (!rows || user !== latestUser || model !== nextModel) snapshot = undefined;
    user = latestUser;
    model = nextModel;
    visibleRows = rows;
    return user;
  }

  function openIndex(): string | undefined {
    if (snapshot) return snapshot.hint;
    if (!visibleRows) return undefined;
    const hint = compressionHint(visibleRows, Math.min(MAX_INDEX_CHARS, model?.contextWindow ?? MAX_INDEX_CHARS));
    if (hint === undefined) return undefined;
    snapshot = { hint, rows: visibleRows, attempts: 0 };
    return hint;
  }

  pi.registerTool({
    name: RECONSTRUCT_TOOL,
    label: "Reconstruct context",
    description: "Submit a raw Edit-Script for the active compaction hint, or send index to request an index.",
    ...freeformInput,
    executionMode: "sequential",
    renderCall(_args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold(RECONSTRUCT_TOOL)), 0, 0);
    },
    async execute(_id, { input }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      if (input.trim() === "index") {
        const rows = visibleRows;
        if (!rows || ctx.model !== model) throw new Error("The current history index is unavailable.");
        if (!snapshot && !rows.some((row) => !row.protected)) return result("There are no conversation entries to edit yet.");
        const hint = openIndex();
        if (hint === undefined) throw new Error("The history index is too large for this model.");
        return result(`Compaction Hint:\n${hint}`);
      }
      if (!snapshot || ctx.model !== model) throw new Error("No active compaction hint. Send index for a fresh one.");

      const resolved = resolvePlan(input, snapshot.rows);
      if ("reason" in resolved) {
        if (!resolved.retry) {
          snapshot = undefined;
          return result(`Context unchanged: ${resolved.reason}`);
        }
        if (++snapshot.attempts >= MAX_PLAN_ATTEMPTS) {
          snapshot = undefined;
          throw new Error(`Context unchanged after ${MAX_PLAN_ATTEMPTS} attempts: ${resolved.reason}`);
        }
        throw new Error(`${resolved.reason} Retry with the same index and a corrected Edit-Script.`);
      }
      snapshot = undefined;
      save(resolved.record, input);
      const { warning } = resolved.record;
      return result(warning
        ? `Context partially reconstructed. ${warning}\nGet a fresh index before editing these entries again.`
        : "Context reconstructed. Continue the user's task.");
    },
  });

  return { setRequest, openIndex };
}
