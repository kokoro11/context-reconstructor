/** Let the current model fetch a branch-local index and submit an Edit-Script against it. */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RECONSTRUCT_TOOL } from "./guidance.ts";
import type { RecordData, Row } from "./history.ts";
import { resolvePlan } from "./plan.ts";
import { compressionHint, MAX_PLAN_ATTEMPTS } from "./planner.ts";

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
    description: "Read the current history index with {}. Apply an Edit-Script with its index and script.",
    parameters: Type.Object({
      index: Type.Optional(Type.String({ description: "Index identifier returned by the tool." })),
      script: Type.Optional(Type.String({ description: "Edit-Script targeting that history index." })),
    }),
    executionMode: "sequential",
    async execute(_id, { index, script }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      if (index === undefined && script === undefined) {
        const rows = visibleRows;
        if (!rows || ctx.model !== model) throw new Error("The current history index is unavailable.");
        if (!rows.some((row) => !row.protected)) return result("There are no conversation entries to edit yet.");
        const hint = compressionHint(rows, Math.min(MAX_INDEX_CHARS, model?.contextWindow ?? MAX_INDEX_CHARS));
        if (hint === undefined) throw new Error("The history index is too large for this model.");
        const id = uuidv7();
        snapshot = { index: id, rows, attempts: 0 };
        return result(`Index: ${id}\n\n${hint}`);
      }
      if (!script?.trim() || !index) throw new Error("Provide both index and script, or call with {} to fetch the index.");
      if (!snapshot || snapshot.index !== index || ctx.model !== model) {
        throw new Error("This history index has expired. Call reconstruct with {} for a fresh index.");
      }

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
        throw new Error(resolved.reason);
      }
      snapshot = undefined;
      save(resolved.record, script);
      return result("Context reconstructed. Continue the user's task.");
    },
  });

  return { setRequest };
}
