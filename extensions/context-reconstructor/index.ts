/** Wire branch-local reconstruction into Pi's request, command, and session lifecycle. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  DEFAULT_COMPACTION_SETTINGS,
  estimateTokens,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { indexHistory, readRecord, RECORD_TYPE, renderHistory, type Row } from "./history.ts";
import { resolvePlan } from "./plan.ts";
import { requestCorrection, requestScript } from "./planner.ts";
import { NOTICE_TYPE, registerTranscript, requestDetail, type CardDetail } from "./transcript.ts";

type Reconstruction =
  | { status: "applied" }
  | { status: "unchanged" | "cancelled" | "failed"; reason: string; detail?: CardDetail };

function historyTip(manager: ExtensionContext["sessionManager"]): string | undefined {
  // Our notices and planner usage advance the leaf without changing the indexed history.
  let entry = manager.getLeafEntry();
  while ((entry?.type === "custom" && entry.customType === NOTICE_TYPE) ||
         (entry?.type === "usage" && entry.kind === RECORD_TYPE)) {
    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
  }
  return entry?.id;
}

function contextTokens(messages: AgentMessage[]): number {
  const system = getCurrentSystemMessage(messages);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of messages) {
    if (message.role !== "system") tokens += estimateTokens(message);
  }
  return tokens;
}

function recentUsage(messages: AgentMessage[], model: ExtensionContext["model"], after: number): number {
  let trailing = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "assistant" && message.timestamp > after && message.model === model?.id &&
        message.provider === model.provider && message.stopReason !== "error" && message.stopReason !== "aborted") {
      const tokens = calculateContextTokens(message.usage);
      if (tokens > 0) return tokens + trailing;
    }
    trailing += estimateTokens(message);
  }
  return 0;
}

function threshold(pi: ExtensionAPI, ctx: ExtensionContext): number {
  const model = ctx.model;
  if (!model) return Infinity;
  const flag = pi.getFlag("reconstruct-threshold");
  if (typeof flag === "string" && /^\d+$/.test(flag) && Number.isSafeInteger(Number(flag)) && Number(flag) > 0) {
    return Number(flag);
  }
  const settings = pi.getSettings().compaction;
  if (settings?.enabled === false) return Infinity;
  const reserve = settings?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens
    ?? settings?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  return Math.max(1, model.contextWindow - reserve);
}

export default function contextReconstructor(pi: ExtensionAPI): void {
  const notice = registerTranscript(pi);
  const showRequest = (headline: string) => (request: TranscriptContext) => {
    notice(headline, "info", requestDetail(request));
  };
  let editTime: number | undefined;
  let active: AbortController | undefined;
  let shuttingDown = false;
  let lastAttempt: { message: string; model: ExtensionContext["model"] } | undefined;

  function clearRun(): void {
    active?.abort();
    active = undefined;
    lastAttempt = undefined;
  }

  function restore(ctx: ExtensionContext): void {
    clearRun();
    const lastEdit = ctx.sessionManager.getBranch().findLast((entry) =>
      entry.type === "custom" && entry.customType === RECORD_TYPE && readRecord(entry.data) !== undefined,
    );
    editTime = lastEdit ? Date.parse(lastEdit.timestamp) : undefined;
  }

  async function reconstruct(rows: Row[], ctx: ExtensionContext, instructions: string, limit?: number): Promise<Reconstruction> {
    if (active) return { status: "unchanged", reason: "Reconstruction is already running." };
    if (!ctx.model) return { status: "unchanged", reason: "Select a model before reconstructing." };
    if (!rows.some((row) => !row.protected)) {
      return { status: "unchanged", reason: "There are no conversation entries to edit yet. Send a message first." };
    }
    const model = ctx.model;
    const tip = historyTip(ctx.sessionManager);
    const controller = new AbortController();
    active = controller;
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
    try {
      let corrected = false;
      let rewritten = false;
      let plan = await requestScript(ctx, model, rows, signal, instructions, {
        onRequest: showRequest("Asking the model for an edit plan…"),
      });
      for (;;) {
        signal.throwIfAborted();
        if (historyTip(ctx.sessionManager) !== tip || ctx.model !== model) {
          return { status: "cancelled", reason: "The conversation or model changed during planning. Run /reconstruct again." };
        }
        const { response } = plan;
        pi.appendUsage({ kind: RECORD_TYPE, model: response.model, provider: response.provider, usage: response.usage });
        if ("reason" in plan) {
          return { status: "unchanged", reason: plan.reason, detail: plan.reply ? { kind: "reply", text: plan.reply } : undefined };
        }
        const resolved = resolvePlan(plan.script, rows);
        if ("reason" in resolved) {
          const detail: CardDetail = { kind: "script", text: plan.script };
          const { reason, retry } = resolved;
          if (retry === "format" && !corrected) {
            corrected = true;
            plan = await requestCorrection(ctx, model, signal, reason, plan.script, showRequest("Asking for a corrected plan…"));
            continue;
          }
          if (retry === "rewrite") {
            if (rewritten) return { status: "failed", reason, detail };
            rewritten = true;
            notice(reason, "warning", detail);
            plan = await requestScript(ctx, model, rows, signal, instructions, {
              retryReason: reason,
              onRequest: showRequest("Asking for a new plan…"),
            });
            continue;
          }
          return { status: "unchanged", reason, detail };
        }
        const { record } = resolved;
        if (limit !== undefined && contextTokens(renderHistory(rows, new Map(record.edits), record.summary)) >= limit) {
          return { status: "unchanged", reason: "The edit plan would not reduce the context size." };
        }
        pi.appendEntry(RECORD_TYPE, { ...record, script: plan.script });
        editTime = Date.now();
        return { status: "applied" };
      }
    } catch (error) {
      if (signal.aborted) return { status: "cancelled", reason: "Reconstruction was cancelled." };
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    } finally {
      if (active === controller) active = undefined;
    }
  }

  pi.registerFlag("reconstruct-threshold", {
    type: "string",
    description: "Override the automatic reconstruction threshold in tokens",
  });
  pi.on("session_start", (_event, ctx) => {
    restore(ctx);
    const flag = pi.getFlag("reconstruct-threshold");
    if (typeof flag === "string" && (!/^\d+$/.test(flag) || !Number.isSafeInteger(Number(flag)) || Number(flag) < 1)) {
      notice("--reconstruct-threshold requires a positive integer; using Pi settings.", "warning");
    }
  });
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", () => {
    shuttingDown = true;
    clearRun();
  });

  // Pi's built-in compaction rewrites the transcript head even with a custom
  // summary. Use the request hook instead, where the original prefix survives.
  pi.on("session_before_compact", (event) => {
    if (event.reason === "manual") notice("Use /reconstruct to edit this session's context.");
    return { cancel: true };
  });

  pi.registerCommand("reconstruct", {
    description: "Reconstruct context with an Edit-Script; optional text guides the model",
    handler: async (args, ctx) => {
      if (!ctx.isIdle() || active) {
        notice("Wait for the current request to finish before reconstructing.", "warning");
        return;
      }
      const rows = indexHistory(ctx.sessionManager.buildSessionProjection());
      const result = await reconstruct(rows, ctx, args.trim());
      if (shuttingDown || result.status === "applied") return;
      if (result.status === "failed") notice(`Reconstruction failed: ${result.reason}`, "error", result.detail);
      else notice(`Context unchanged: ${result.reason}`, "info", result.detail);
    },
  });

  pi.on("context_with_system", async (event, ctx) => {
    const trigger = threshold(pi, ctx);
    const hasEdits = editTime !== undefined;
    if (!hasEdits && (active || trigger === Infinity)) return;
    const usage = trigger === Infinity ? 0 : recentUsage(event.messages, ctx.model, editTime ?? 0);
    const originalEstimate = !hasEdits ? contextTokens(event.messages) : 0;
    if (!hasEdits && Math.max(usage, originalEstimate) <= trigger) return;
    const projection = ctx.sessionManager.buildSessionProjection();
    const rows = indexHistory(projection, event.messages);
    if (!rows) return;
    const messages = hasEdits ? renderHistory(rows) : event.messages;
    const estimate = trigger === Infinity ? 0 : hasEdits ? contextTokens(messages) : originalEstimate;
    const latest = rows.findLast((row) => row.role !== "SYSTEM")?.key;
    if (!active && latest && Math.max(usage, estimate) > trigger &&
        (lastAttempt?.message !== latest || lastAttempt.model !== ctx.model)) {
      lastAttempt = { message: latest, model: ctx.model };
      const currentUser = rows.findLast((row) => row.role === "USER");
      if (currentUser) currentUser.protected = true;
      const result = await reconstruct(rows, ctx, "", estimate);
      if (result.status === "failed" && !shuttingDown) notice(`Reconstruction failed: ${result.reason}`, "error", result.detail);
      if (result.status === "applied") {
        const updated = indexHistory(ctx.sessionManager.buildSessionProjection(), event.messages);
        if (updated) {
          lastAttempt = { message: updated.findLast((row) => row.role !== "SYSTEM")?.key ?? latest, model: ctx.model };
          return { messages: renderHistory(updated) };
        }
      }
    }
    return hasEdits ? { messages } : undefined;
  });
}
