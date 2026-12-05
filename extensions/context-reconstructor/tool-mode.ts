/** Let the current model fetch a branch-local index and submit an Edit-Script against it. */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
  let snapshot: { index: string; rows: Row[]; attempts: number } | undefined;

  // Capture the history offered to the model, before the model's own tool
  // call is appended. A new user message, branch, or model invalidates a draft.
  function setRequest(rows?: Row[], nextModel?: ExtensionContext["model"]) {
    const latestUser = rows?.findLast((row) => row.role === "USER");
    if (!rows || user !== latestUser?.key || model !== nextModel) snapshot = undefined;
    if (latestUser) latestUser.protected = true;
    user = latestUser?.key;
    model = nextModel;
    visibleRows = rows;
    return user;
  }

  pi.registerTool({
    name: RECONSTRUCT_TOOL,
    label: "Reconstruct context",
    description: "Send index to read the current history index, or its returned index line followed by an Edit-Script.",
    ...freeformInput,
    executionMode: "sequential",
    async execute(_id, { input }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const text = input.trimStart();
      if (text.trimEnd() === "index") {
        const rows = visibleRows;
        if (!rows || ctx.model !== model) throw new Error("The current history index is unavailable.");
        if (!rows.some((row) => !row.protected)) return result("There are no conversation entries to edit yet.");
        const hint = compressionHint(rows, Math.min(MAX_INDEX_CHARS, model?.contextWindow ?? MAX_INDEX_CHARS));
        if (hint === undefined) throw new Error("The history index is too large for this model.");
        const id = uuidv7();
        snapshot = { index: id, rows, attempts: 0 };
        return result(`index ${id}\n\n${hint}`);
      }
      const header = /^index[ \t]+(\S+)[ \t]*\r?\n/.exec(text);
      if (!header) throw new Error("Send index to get the history index, or start with its returned index line followed by an Edit-Script.");
      if (!snapshot || snapshot.index !== header[1] || ctx.model !== model) {
        throw new Error("This history index has expired. Send index for a fresh one.");
      }

      const script = text.slice(header[0].length);
      const resolved = resolvePlan(script, snapshot.rows);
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
      save(resolved.record, script);
      const { warning } = resolved.record;
      return result(warning
        ? `Context partially reconstructed. ${warning}\nGet a fresh index before editing these entries again.`
        : "Context reconstructed. Continue the user's task.");
    },
  });

  return { setRequest };
}
