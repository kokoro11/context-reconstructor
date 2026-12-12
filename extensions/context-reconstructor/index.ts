/** Plan and save reconstructions at Pi's request and session boundaries. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SettingsManager,
  type AgentBeforeSettleEvent,
  type AgentEndEvent,
  type CompactionEntryDraft,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { NOTICE_TYPE, readCheckpoint, RECORD_TYPE } from "./checkpoint.ts";
import { registerEditorProgress } from "./editor-progress.ts";
import { indexHistory, sessionTokens, type HistoryProjection, type Row } from "./history.ts";
import { createNativeRequest } from "./native-request.ts";
import { evaluatePlan } from "./plan.ts";
import { MAX_PLAN_ATTEMPTS, PLAN_WINDOW_ERROR, preparePlan, requestScript, type PreviousAttempt } from "./planner.ts";
import { registerHintPreview } from "./preview.ts";
import { startReconstruction } from "./progress.ts";
import { providerMessages, type PlannerModel } from "./request-context.ts";
import { bindSessionContext, captureSessions } from "./session-context.ts";
import { DEFAULT_SETTINGS, readSettings, threshold } from "./settings.ts";
import { estimateHistoryTokens } from "./token-size.ts";
import { registerTranscript, replyDetail, requestDetail, type CardDetail, type ReconstructionOutcome } from "./transcript.ts";
import { bindCheckpointView } from "./tree.ts";

type Reconstruction = { status: "applied"; draft: CompactionEntryDraft } | { status: "unchanged" } | ReconstructionOutcome;
type ReconstructionOptions = {
  tokensBefore: number;
  mode: "manual" | "beforeRequest" | "afterReply";
  instructions?: string;
  signal?: AbortSignal;
  rows?: Row[];
};

function isConversationMessage(message: AgentMessage): boolean {
  return message.role !== "system" && !(message.role === "bashExecution" && message.excludeFromContext);
}

function historyTip(manager: ExtensionContext["sessionManager"]): string | undefined {
  // Our notices and planner usage advance the leaf without changing the indexed history.
  let entry = manager.getLeafEntry();
  while ((entry?.type === "custom" && entry.customType === NOTICE_TYPE) ||
         (entry?.type === "usage" && entry.kind === RECORD_TYPE)) {
    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
  }
  return entry?.id;
}

export default function contextReconstructor(pi: ExtensionAPI): void {
  captureSessions();
  const transcript = registerTranscript(pi);
  registerEditorProgress(pi);
  const nativeRequest = createNativeRequest(pi);
  const { notice } = transcript;
  let binding: ReturnType<typeof bindSessionContext>;
  let releaseView: (() => void) | undefined;
  let active: ReturnType<typeof startReconstruction> | undefined;
  let shuttingDown = false;
  let atUserStart = false;
  let stopAfterReply: (() => void) | undefined;
  let lastAttempt: { entryId: string; tip: string; model: ExtensionContext["model"] } | undefined;
  let settings = DEFAULT_SETTINGS;

  function disarmAfterReply(): void {
    stopAfterReply?.();
    stopAfterReply = undefined;
  }

  function clearRun(): void {
    const run = active;
    active = undefined;
    if (run) {
      run.controller.abort();
      run.close(false);
    }
    atUserStart = false;
    lastAttempt = undefined;
    disarmAfterReply();
  }

  function alreadyAttempted(ctx: ExtensionContext): boolean {
    if (!lastAttempt || lastAttempt.model !== ctx.model) return false;
    const manager = ctx.sessionManager;
    // Notices, usage and other metadata can advance the leaf without changing the conversation.
    for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
      if (entry.id === lastAttempt.tip) return true;
      if (entry.type === "context_edit" || (entry.type === "compaction" && !readCheckpoint(entry)) || entry.type === "branch_summary" ||
          entry.type === "custom_message" || (entry.type === "message" && isConversationMessage(entry.message))) return false;
    }
    return false;
  }

  function claimAutomatic(projection: HistoryProjection, ctx: ExtensionContext): boolean {
    if (active) return false;
    // Use the original conversation position so applying an edit doesn't rearm the same attempt.
    const latest = projection.entries.findLast(({ messages }) => messages.some(isConversationMessage))?.sourceEntry.id;
    if (!latest) return false;
    const tip = ctx.sessionManager.getLeafEntry()!.id;
    if (lastAttempt?.entryId === latest && lastAttempt.model === ctx.model) {
      lastAttempt.tip = tip;
      return false;
    }
    lastAttempt = { entryId: latest, tip, model: ctx.model };
    return true;
  }

  function reportOutcome(result: Reconstruction): void {
    if (!shuttingDown && (result.status === "failed" || result.status === "cancelled")) {
      transcript.finish(result);
    }
  }

  function armAfterReply(event: AgentEndEvent, ctx: ExtensionContext): void {
    disarmAfterReply();
    const trigger = threshold(settings.trigger, pi, ctx.model);
    if (trigger === Infinity || active) return;
    const reply = event.messages.findLast((message) => message.role === "assistant");
    if (!reply || reply.stopReason === "error" || reply.stopReason === "aborted" || alreadyAttempted(ctx)) return;
    const manager = ctx.sessionManager;
    const tip = manager.getLeafEntry()?.id;
    const tokens = sessionTokens(manager, () => manager.buildSessionProjection().messages);
    if (tokens <= trigger) return;

    // Pi builds full branch previews merely because a boundary handler is registered.
    // Keep the actionable event for eligible runs so Pi still owns continuations and its input queue.
    stopAfterReply = pi.on("agent_before_settle", (event, ctx) => afterAssistant(event, ctx, tip, tokens));
  }

  async function afterAssistant(
    event: AgentBeforeSettleEvent, ctx: ExtensionContext, tip: string | undefined, tokensAtEnd: number,
  ) {
    disarmAfterReply();
    const { context, outcome } = event;
    if (outcome !== "completed" || event.continue || context.pendingMessages.length || active) return;
    const trigger = threshold(settings.trigger, pi, ctx.model);
    if (trigger === Infinity) return;
    const { contextMessages: messages, contextEntries: entries } = context;
    const manager = ctx.sessionManager;
    const projection = { messages, entries };
    const rows = event.entries.length ? indexHistory(projection, settings.protectedMessages) : undefined;
    const tokensBefore = rows ? estimateHistoryTokens(messages, rows)
      : manager.getLeafEntry()?.id === tip ? tokensAtEnd : sessionTokens(manager, messages);
    if (tokensBefore <= trigger || !claimAutomatic(projection, ctx)) {
      return;
    }
    const result = await reconstruct(projection, ctx, { mode: "afterReply", tokensBefore, rows });
    reportOutcome(result);
    if (result.status === "applied") {
      return { entries: [...event.entries, result.draft] };
    }
  }

  function restore(): void {
    clearRun();
    nativeRequest.clear();
  }

  function shutdown(): void {
    shuttingDown = true;
    clearRun();
    nativeRequest.stop();
    binding?.release();
    binding = undefined;
    releaseView?.();
    releaseView = undefined;
  }

  function planning(
    projection: HistoryProjection, rows: Row[], ctx: ExtensionContext, model: PlannerModel, instructions: string,
  ) {
    const requestSettings = SettingsManager.inMemory(pi.getSettings());
    const blockImages = requestSettings.getBlockImages();
    const history = projection.messages;
    const { prefixMode, summaryGuide } = settings;
    const native = prefixMode ? nativeRequest.forPlanning(ctx, model, history, blockImages)
      : { model, messages: providerMessages(history, blockImages) };
    const source = { ...native, prefixMode };
    return { source, requestSettings, buildPrompt: preparePlan(source, rows, instructions, summaryGuide) };
  }

  async function reconstruct(
    projection: HistoryProjection, ctx: ExtensionContext, options: ReconstructionOptions,
  ): Promise<Reconstruction> {
    if (active) return { status: "unchanged" };
    if (!ctx.model) return { status: "failed", reason: "Select a model before reconstructing." };
    const { tokensBefore, mode, instructions = "" } = options;
    const rows = options.rows ?? indexHistory(projection, settings.protectedMessages);
    if (!rows.some((row) => !row.protected)) return { status: "unchanged" };
    const model = ctx.model;
    const tip = historyTip(ctx.sessionManager);
    const run = startReconstruction(ctx, mode === "manual");
    active = run;
    const { controller } = run;
    const parentSignal = options.signal ?? ctx.signal;
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
    try {
      const { source, requestSettings, buildPrompt } = planning(projection, rows, ctx, model, instructions);
      let previous: PreviousAttempt | undefined;
      for (let attempt = 1; ; attempt++) {
        const prompt = buildPrompt(previous);
        if (!prompt) return { status: "failed", reason: PLAN_WINDOW_ERROR };
        signal.throwIfAborted();
        const label = previous ? "Asking for a new plan" : "Asking the model for an edit plan";
        notice(`${label} (attempt ${attempt}/${MAX_PLAN_ATTEMPTS})…`, "info", requestDetail(prompt));
        const plan = await requestScript(ctx, source, signal, prompt, requestSettings);
        signal.throwIfAborted();
        if (historyTip(ctx.sessionManager) !== tip || ctx.model !== model) {
          return { status: "cancelled", reason: "The conversation or model changed during planning. Run /reconstruct again." };
        }
        const { response } = plan;
        if (response) {
          pi.appendUsage({ kind: RECORD_TYPE, model: response.model, provider: response.provider, usage: response.usage });
        }
        const result = "script" in plan ? evaluatePlan(plan.script, rows, tokensBefore, plan.response.usage.cacheRead) : plan;
        if (!("reason" in result)) {
          if (mode !== "afterReply") {
            binding!.save(result);
          }
          return { status: "applied", draft: { type: "compaction", summary: "", firstKeptEntryId: null, details: result } };
        }
        const { reason, retry } = result;
        if (!retry && !("failed" in result)) {
          return { status: "unchanged" };
        }
        const detail: CardDetail | undefined = "script" in plan
          ? { kind: "script", text: plan.script }
          : response && replyDetail(response);
        if (!retry || attempt === MAX_PLAN_ATTEMPTS) {
          return { status: "failed", reason, detail };
        }
        transcript.retry(attempt, MAX_PLAN_ATTEMPTS, reason, detail);
        previous = { reason, draft: "script" in plan ? plan.script : plan.draft };
      }
    } catch (error) {
      if (signal.aborted) return { status: "cancelled", reason: "Reconstruction was cancelled." };
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    } finally {
      if (active === run) {
        active = undefined;
        run.close(true);
      }
    }
  }

  pi.on("session_start", (_event, ctx) => {
    restore();
    settings = readSettings(pi, (message) => notice(message, "warning"));
    binding = bindSessionContext(ctx.sessionManager, (signal) => beforeRequest(ctx, signal), (messages) => {
      if (settings.prefixMode) nativeRequest.expect(ctx, messages);
    }, shutdown);
    if (!binding) {
      notice("This Pi installation cannot read reconstruction checkpoints.", "warning");
      return;
    }
    if (ctx.mode === "tui") releaseView = bindCheckpointView(ctx.sessionManager);
    if (settings.prefixMode) nativeRequest.start(ctx);
    if (settings.noMidRunTrigger && settings.trigger.type !== "never") {
      pi.on("agent_end", armAfterReply);
      pi.on("agent_settled", disarmAfterReply);
    }
  });
  pi.on("before_agent_start", (event) => {
    atUserStart = event.messageType === "user";
  });
  pi.on("input", (_event, ctx) => {
    const ready = active?.inputReady;
    if (!ready) return;
    // Pi's terminal loop already waits for /reconstruct. Concurrent SDK or RPC
    // prompts reach this hook early; resume the original input after the plan.
    if (ctx.hasUI) ctx.ui.notify("Message queued for after reconstruction.", "info");
    return ready.then((resume) => {
      if (resume) return { action: "continue" };
      if (ctx.hasUI && !shuttingDown) ctx.ui.notify("The session changed. Send your message again.", "warning");
      return { action: "handled" };
    });
  });
  const guardManualReconstruction = (_event: unknown, ctx: ExtensionContext) => {
    if (!active?.inputReady) return;
    if (ctx.hasUI) ctx.ui.notify("Wait for reconstruction to finish before changing sessions or branches.", "info");
    return { cancel: true };
  };
  pi.on("session_before_switch", guardManualReconstruction);
  pi.on("session_before_fork", guardManualReconstruction);
  pi.on("session_before_tree", guardManualReconstruction);
  pi.on("session_tree", restore);
  pi.on("session_shutdown", shutdown);

  pi.on("session_before_compact", (event) => {
    if (!binding) return;
    if (event.reason === "manual") notice("Use /reconstruct to edit this session's context.");
    return { cancel: true };
  });

  pi.registerCommand("reconstruct", {
    description: "Reconstruct context with an Edit-Script; optional text guides the model",
    handler: async (args, ctx) => {
      if (!binding) {
        notice("This Pi installation cannot save reconstruction checkpoints.", "warning");
        return;
      }
      if (!ctx.isIdle() || active) {
        notice("Wait for the current request to finish before reconstructing.", "warning");
        return;
      }
      const projection = ctx.sessionManager.buildSessionProjection();
      const tokensBefore = sessionTokens(ctx.sessionManager, projection.messages);
      reportOutcome(await reconstruct(projection, ctx, { mode: "manual", tokensBefore, instructions: args.trim() }));
    },
  });
  registerHintPreview(pi, (ctx, model, focus) => {
    const projection = ctx.sessionManager.buildSessionProjection();
    const rows = indexHistory(projection, settings.protectedMessages);
    return planning(projection, rows, ctx, model, focus).buildPrompt();
  });

  function beforeRequest(ctx: ExtensionContext, signal?: AbortSignal): Promise<void> | undefined {
    const mayTrigger = !settings.noMidRunTrigger || atUserStart;
    atUserStart = false;
    if (!mayTrigger || active || signal?.aborted) return;
    const trigger = threshold(settings.trigger, pi, ctx.model);
    if (trigger === Infinity || alreadyAttempted(ctx)) return;
    const manager = ctx.sessionManager;
    let projected: HistoryProjection | undefined;
    const tokensBefore = sessionTokens(manager, () => (projected ??= manager.buildSessionProjection()).messages);
    if (tokensBefore <= trigger) return;
    const projection = projected ?? manager.buildSessionProjection();
    if (!claimAutomatic(projection, ctx)) return;
    return reconstruct(projection, ctx, { mode: "beforeRequest", tokensBefore, signal }).then(reportOutcome);
  }
}
