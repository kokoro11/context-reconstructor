/** Wire branch-local reconstruction into Pi's request, command, and session lifecycle. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, getCurrentSystemMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateTokens,
  type AgentBeforeSettleEvent,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { COMPACTION_HINT, editGuide } from "./guidance.ts";
import { hiddenReasoningSavings, indexHistory, isToolReminder, protectHistory, readRecord, RECORD_TYPE, REMINDER_TYPE, renderHistory, type RecordData, type Row } from "./history.ts";
import { resolvePlan } from "./plan.ts";
import { MAX_PLAN_ATTEMPTS, requestCorrection, requestScript } from "./planner.ts";
import { registerHintPreview } from "./preview.ts";
import type { PlanRejection } from "./script.ts";
import { DEFAULT_SETTINGS, readSettings, threshold } from "./settings.ts";
import { RECONSTRUCT_TOOL } from "./tool-input.ts";
import { registerToolMode } from "./tool-mode.ts";
import { NOTICE_TYPE, registerTranscript, replyDetail, requestDetail, type CardDetail } from "./transcript.ts";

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
    if (message.role !== "system" && !isToolReminder(message)) tokens += estimateTokens(message);
  }
  return tokens;
}

function reducesContext(rows: readonly Row[], record: RecordData, limit: number): boolean {
  const changes = new Map(record.edits);
  const detached = record.detached ? new Set(record.detached) : undefined;
  const projected = contextTokens(renderHistory(rows, { changes, summary: record.summary, detached }));
  return projected < limit + hiddenReasoningSavings(rows, changes);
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
    if (!isToolReminder(message)) trailing += estimateTokens(message);
  }
  return 0;
}

export default function contextReconstructor(pi: ExtensionAPI): void {
  const notice = registerTranscript(pi);
  const showRequest = (headline: string) => (request: TranscriptContext) => {
    notice(headline, "info", requestDetail(request));
  };
  let editTime: number | undefined;
  let active: AbortController | undefined;
  let shuttingDown = false;
  let runStart: "user" | { focus: string } | undefined;
  let lastAttempt: { message: string; model: ExtensionContext["model"] } | undefined;
  let settings = DEFAULT_SETTINGS;
  let toolMode: ReturnType<typeof registerToolMode> | undefined;
  let toolGuide = "";

  function clearRun(): void {
    active?.abort();
    active = undefined;
    runStart = undefined;
    lastAttempt = undefined;
    toolMode?.setRequest();
  }

  async function tryAutomatic(rows: Row[], ctx: ExtensionContext, estimate: number): Promise<boolean> {
    const latest = rows.findLast((row) => row.role !== "SYSTEM")?.key;
    if (active || !latest || (lastAttempt?.message === latest && lastAttempt.model === ctx.model)) return false;
    lastAttempt = { message: latest, model: ctx.model };
    const currentUser = rows.findLast((row) => row.role === "USER");
    if (currentUser) currentUser.protected = true;
    const result = await reconstruct(rows, ctx, "", estimate);
    if (result.status === "failed" && !shuttingDown) notice(`Reconstruction failed: ${result.reason}`, "error", result.detail);
    return result.status === "applied";
  }

  async function afterAssistant(event: AgentBeforeSettleEvent, ctx: ExtensionContext): Promise<void> {
    const { context, outcome } = event;
    if (outcome !== "completed" || event.continue || context.pendingMessages.length || active) return;
    const trigger = threshold(settings.trigger, pi, ctx.model);
    if (trigger === Infinity) return;
    const { contextMessages: messages, contextEntries: entries } = context;
    const usage = recentUsage(messages, ctx.model, editTime ?? 0);
    const originalEstimate = editTime === undefined ? contextTokens(messages) : 0;
    if (editTime === undefined && Math.max(usage, originalEstimate) <= trigger) return;
    const rows = event.entries.length
      ? indexHistory(ctx.sessionManager.buildSessionProjection(), messages)
      : indexHistory({ messages, entries });
    if (!rows) return;
    const estimate = editTime === undefined ? originalEstimate : contextTokens(renderHistory(rows));
    if (Math.max(usage, estimate) > trigger) await tryAutomatic(rows, ctx, estimate);
  }

  function save(record: RecordData, script?: string): void {
    pi.appendEntry(RECORD_TYPE, { ...record, script });
    toolMode?.setRequest();
    editTime = Date.now();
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
    protectHistory(rows, settings.protectedMessages);
    if (!rows.some((row) => !row.protected)) {
      return { status: "unchanged", reason: "There are no conversation entries to edit yet. Send a message first." };
    }
    const model = ctx.model;
    const tip = historyTip(ctx.sessionManager);
    const controller = new AbortController();
    active = controller;
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
    try {
      let retry: { reason: string; draft?: string } | undefined;
      for (let attempt = 1; ; attempt++) {
        const progress = (label: string) => showRequest(`${label} (attempt ${attempt}/${MAX_PLAN_ATTEMPTS})…`);
        const correction = retry?.draft === undefined ? undefined
          : requestCorrection(ctx, model, signal, retry.reason, retry.draft, progress("Asking for a corrected plan"));
        const plan = await (correction ?? requestScript(ctx, model, rows, signal, instructions, {
          retryReason: retry?.reason,
          summaryGuide: settings.summaryGuide,
          onRequest: progress(retry ? "Asking for a new plan" : "Asking the model for an edit plan"),
        }));
        signal.throwIfAborted();
        if (historyTip(ctx.sessionManager) !== tip || ctx.model !== model) {
          return { status: "cancelled", reason: "The conversation or model changed during planning. Run /reconstruct again." };
        }
        const { response } = plan;
        if (response) {
          pi.appendUsage({ kind: RECORD_TYPE, model: response.model, provider: response.provider, usage: response.usage });
        }
        const script = "script" in plan ? plan.script : undefined;
        const resolved = "script" in plan ? resolvePlan(plan.script, rows) : plan;
        let rejection: PlanRejection;
        if ("record" in resolved) {
          const { record } = resolved;
          if (limit === undefined || reducesContext(rows, record, limit)) {
            save(record, script);
            return { status: "applied" };
          }
          rejection = { reason: "The edit plan would not reduce the context size.", retry: "rewrite" };
        } else {
          rejection = resolved;
        }
        const detail: CardDetail | undefined = script === undefined
          ? response && replyDetail(response)
          : { kind: "script", text: script };
        const { reason } = rejection;
        if (!rejection.retry) return { status: "unchanged", reason, detail };
        if (attempt === MAX_PLAN_ATTEMPTS) return { status: "failed", reason, detail };
        notice(`Attempt ${attempt}/${MAX_PLAN_ATTEMPTS}: ${reason}`, "warning", detail);
        retry = {
          // Provider errors can contain request diagnostics. Show them locally only.
          reason: !response || response.stopReason === "error" ? "The model request failed." : reason,
          draft: rejection.retry === "format" ? script : undefined,
        };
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
    settings = readSettings(pi, (message) => notice(message, "warning"));
    if (settings.toolMode) {
      toolMode = registerToolMode(pi, save);
      toolGuide = `This section is the manual for the reconstruct tool.\n\n${editGuide(settings.summaryGuide, true)}`;
    } else if (settings.noMidRunTrigger && settings.trigger.type !== "never") {
      pi.on("agent_before_settle", afterAssistant);
    }
  });
  pi.on("before_agent_start", (event) => {
    runStart = event.messageType === "user" ? "user"
      : event.message.customType === REMINDER_TYPE ? { focus: contentText(event.message.content) } : undefined;
    toolMode?.setRequest();
    if (toolMode && event.systemPromptOptions.selectedTools.includes(RECONSTRUCT_TOOL)) {
      event.systemPromptOptions.sections[RECONSTRUCT_TOOL] = toolGuide;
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
      const focus = args.trim();
      if (toolMode) {
        if (!ctx.model) {
          notice("Select a model before reconstructing.", "warning");
          return;
        }
        if (!pi.getActiveTools().includes(RECONSTRUCT_TOOL)) {
          notice("Enable the reconstruct tool before requesting an edit plan.", "warning");
          return;
        }
        // Start a normal Pi turn. The request hook replaces this private
        // trigger with a hint indexed against the actual request history.
        pi.sendMessage({
          customType: REMINDER_TYPE,
          content: focus,
          display: false,
        }, { triggerTurn: true });
        return;
      }
      const rows = indexHistory(ctx.sessionManager.buildSessionProjection());
      const result = await reconstruct(rows, ctx, focus);
      if (shuttingDown || result.status === "applied") return;
      if (result.status === "failed") notice(`Reconstruction failed: ${result.reason}`, "error", result.detail);
      else notice(`Context unchanged: ${result.reason}`, "info", result.detail);
    },
  });
  registerHintPreview(pi, () => settings);

  pi.on("context_with_system", async (event, ctx) => {
    // A submitted user prompt permits one check. Tool turns and retries still
    // get the edited history, but never rearm the check.
    const manual = typeof runStart === "object" ? runStart : undefined;
    const mayTrigger = !manual && (!settings.noMidRunTrigger || runStart === "user");
    runStart = undefined;
    const from = event.messages;
    const withoutReminder = from.some(isToolReminder) ? { messages: from.filter((message) => !isToolReminder(message)) } : undefined;
    const trigger = mayTrigger ? threshold(settings.trigger, pi, ctx.model) : Infinity;
    const hasEdits = editTime !== undefined;
    if (!toolMode && !hasEdits && (active || trigger === Infinity)) return withoutReminder;
    const usage = trigger === Infinity ? 0 : recentUsage(from, ctx.model, editTime ?? 0);
    const originalEstimate = !hasEdits && trigger !== Infinity ? contextTokens(from) : 0;
    if (!toolMode && !hasEdits && Math.max(usage, originalEstimate) <= trigger) return withoutReminder;
    const projection = ctx.sessionManager.buildSessionProjection();
    const rows = indexHistory(projection, from);
    if (toolMode && rows) protectHistory(rows, settings.protectedMessages);
    const toolUser = toolMode?.setRequest(rows, ctx.model);
    if (!rows) return withoutReminder;
    const messages = hasEdits ? renderHistory(rows) : withoutReminder?.messages ?? from;
    const projected = hasEdits ? { messages } : withoutReminder;
    const estimate = trigger === Infinity ? 0 : hasEdits ? contextTokens(messages) : originalEstimate;
    if (toolMode) {
      // A manual reminder already covers this user request, including follow-up tool turns.
      const overThreshold = toolUser && Math.max(usage, estimate) > trigger &&
        (lastAttempt?.message !== toolUser || lastAttempt.model !== ctx.model);
      if ((manual || overThreshold) && pi.getActiveTools().includes(RECONSTRUCT_TOOL)) {
        if (toolUser) lastAttempt = { message: toolUser, model: ctx.model };
        const hint = toolMode.openIndex();
        if (hint !== undefined) {
          const content = COMPACTION_HINT + hint + (manual?.focus ? `\n\nUser focus: ${JSON.stringify(manual.focus)}` : "");
          const headline = manual ? "Asking the model for an edit plan…" : "Context threshold reached. Asking the model for an edit plan…";
          notice(headline, "info", { kind: "index", text: content });
          return {
            messages: [...messages, { role: "user", content, timestamp: Date.now() }],
          };
        }
        if (manual) notice("Context unchanged: The history index is too large for this model.", "warning");
      }
      return projected;
    }
    if (Math.max(usage, estimate) > trigger && await tryAutomatic(rows, ctx, estimate)) {
      const updated = indexHistory(ctx.sessionManager.buildSessionProjection(), event.messages);
      if (updated) {
        const message = updated.findLast((row) => row.role !== "SYSTEM")?.key;
        if (message) lastAttempt = { message, model: ctx.model };
        return { messages: renderHistory(updated) };
      }
    }
    return projected;
  });
}
