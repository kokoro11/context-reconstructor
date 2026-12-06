/** Let the current model fetch a branch-local index and submit an Edit-Script against it. */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { RecordData, Row } from "./history.ts";
import { resolvePlan } from "./plan.ts";
import { compressionHint, MAX_PLAN_ATTEMPTS } from "./planner.ts";
import { freeformInput, RECONSTRUCT_TOOL } from "./tool-input.ts";
import type { CardDetail, ReconstructionTranscript } from "./transcript.ts";

const MAX_INDEX_CHARS = 12_000;
const hidden: Component = { render: () => [], invalidate() {} };

type Feedback =
  | { status: "retry"; attempt: number; reason: string; script: string }
  | { status: "unchanged" | "failed"; reason: string; script?: string };

function result(text: string, details?: Feedback): AgentToolResult<Feedback | undefined> {
  return {
    content: [{ type: "text", text }],
    details,
    isError: details?.status === "failed" || details?.status === "retry",
  };
}

export function registerToolMode(
  pi: ExtensionAPI,
  save: (record: RecordData, script: string) => void,
  transcript: ReconstructionTranscript,
) {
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

  pi.on("tool_execution_end", (event) => {
    if (event.toolName !== RECONSTRUCT_TOOL) return;
    const { content, details } = event.result as AgentToolResult<Feedback | undefined>;
    const detail: CardDetail | undefined = details?.script === undefined ? undefined : { kind: "script", text: details.script };
    if (details?.status === "retry") {
      transcript.retry(details.attempt, MAX_PLAN_ATTEMPTS, details.reason, detail);
    } else if (details?.status === "failed" || details?.status === "unchanged") {
      transcript.finish({ status: details.status, reason: details.reason, detail });
    } else if (event.isError) {
      // Pi also reports calls that fail validation before execute runs.
      transcript.finish({ status: "failed", reason: contentText(content) });
    }
  });

  pi.registerTool({
    name: RECONSTRUCT_TOOL,
    label: "Reconstruct context",
    description: "Submit a raw Edit-Script for the active compaction hint, or send index to request an index.",
    ...freeformInput,
    executionMode: "sequential",
    // Both the call and result already have an equivalent reconstruction card.
    renderShell: "self",
    renderCall: () => hidden,
    renderResult: () => hidden,
    async execute(_id, { input }, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      if (input.trim() === "index") {
        const rows = visibleRows;
        if (!rows || ctx.model !== model) throw new Error("The current history index is unavailable.");
        if (!snapshot && !rows.some((row) => !row.protected)) {
          const reason = "There are no conversation entries to edit yet.";
          return result(reason, { status: "unchanged", reason });
        }
        const hadIndex = snapshot !== undefined;
        const hint = openIndex();
        if (hint === undefined) throw new Error("The history index is too large for this model.");
        const text = `Compaction Hint:\n${hint}`;
        if (!hadIndex) transcript.index(text);
        return result(text);
      }
      if (!snapshot || ctx.model !== model) throw new Error("No active compaction hint. Send index for a fresh one.");

      const resolved = resolvePlan(input, snapshot.rows);
      if ("reason" in resolved) {
        const { reason } = resolved;
        if (!resolved.retry) {
          snapshot = undefined;
          return result(`Context unchanged: ${reason}`, { status: "unchanged", reason, script: input });
        }
        const attempt = ++snapshot.attempts;
        if (attempt >= MAX_PLAN_ATTEMPTS) {
          snapshot = undefined;
          return result(`Context unchanged after ${MAX_PLAN_ATTEMPTS} attempts: ${reason}`, {
            status: "failed", reason, script: input,
          });
        }
        return result(`${reason} Retry with the same index and a corrected Edit-Script.`, {
          status: "retry", attempt, reason, script: input,
        });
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
