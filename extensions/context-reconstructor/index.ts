/** Wire branch-local reconstruction into Pi's request, command, and session lifecycle. */

import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SettingsManager,
  type AgentBeforeSettleEvent,
  type AgentEndEvent,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createEditedHistory } from "./edited-history.ts";
import { registerEditorProgress } from "./editor-progress.ts";
import { registerFooterContext } from "./footer-context.ts";
import {
  indexHistory, protectHistory, readRecord, RECORD_TYPE, renderHistory, sessionTokens,
  type Edit, type HistoryProjection, type Row,
} from "./history.ts";
import { createNativeRequest } from "./native-request.ts";
import { resolvePlan } from "./plan.ts";
import { MAX_PLAN_ATTEMPTS, PLAN_WINDOW_ERROR, preparePlan, requestScript, type PreviousAttempt } from "./planner.ts";
import { registerHintPreview } from "./preview.ts";
import { startReconstruction } from "./progress.ts";
import { providerMessages, type PlannerModel } from "./request-context.ts";
import type { PlanRejection } from "./script.ts";
import { DEFAULT_SETTINGS, readSettings, threshold } from "./settings.ts";
import { messageTokens } from "./token-size.ts";
import { NOTICE_TYPE, registerTranscript, replyDetail, requestDetail, type CardDetail, type ReconstructionOutcome } from "./transcript.ts";
import { registerTreeCheckpoints } from "./tree.ts";

type Reconstruction = { status: "applied"; messages: AgentMessage[] } | { status: "unchanged" } | ReconstructionOutcome;
type ReconstructionOptions = {
  tokensBefore: number | null;
  manual?: boolean;
  instructions?: string;
  request?: AgentMessage[];
};
const HISTORY_SHAPE_ERROR = "The request has a different number or type of history entries from the saved conversation.";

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

function estimateEditedTokens(messages: readonly AgentMessage[], rows: readonly Row[], changes?: ReadonlyMap<string, Edit>): number {
  let tokens = 0;
  for (let i = 0; i < messages.length; i++) {
    tokens += messageTokens(messages[i]);
  }
  for (let i = 0; i < rows.length; i++) {
    const { key, block, reasoningTokens, edit } = rows[i];
    if (block?.type === "thinking" && reasoningTokens !== undefined && !edit && !changes?.has(key)) {
      // Pi's estimate already includes the visible thinking text.
      tokens += Math.max(0, reasoningTokens - Math.ceil(block.thinking.length / 4));
    }
  }
  return tokens;
}

export default function contextReconstructor(pi: ExtensionAPI): void {
  const transcript = registerTranscript(pi);
  registerEditorProgress(pi);
  registerFooterContext(pi);
  registerTreeCheckpoints(pi);
  const editedHistory = createEditedHistory();
  const nativeRequest = createNativeRequest(pi);
  const { notice } = transcript;
  let hasEdits = false;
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
    editedHistory.clear();
  }

  function alreadyAttempted(ctx: ExtensionContext): boolean {
    if (!lastAttempt || lastAttempt.model !== ctx.model) return false;
    const manager = ctx.sessionManager;
    // Notices, usage and other metadata can advance the leaf without changing the conversation.
    for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
      if (entry.id === lastAttempt.tip) return true;
      if (entry.type === "context_edit" || entry.type === "compaction" || entry.type === "branch_summary" ||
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
    const tokens = sessionTokens(manager, () => manager.buildSessionProjection().messages, hasEdits);
    if (tokens === null || tokens <= trigger) return;

    // Pi builds full branch previews merely because a boundary handler is registered.
    // Keep the actionable event for eligible runs so Pi still owns continuations and its input queue.
    stopAfterReply = pi.on("agent_before_settle", (event, ctx) => afterAssistant(event, ctx, tip, tokens));
  }

  async function afterAssistant(
    event: AgentBeforeSettleEvent, ctx: ExtensionContext, tip: string | undefined, tokensAtEnd: number,
  ): Promise<void> {
    disarmAfterReply();
    const { context, outcome } = event;
    if (outcome !== "completed" || event.continue || context.pendingMessages.length || active) return;
    const trigger = threshold(settings.trigger, pi, ctx.model);
    if (trigger === Infinity) return;
    const { contextMessages: messages, contextEntries: entries } = context;
    const manager = ctx.sessionManager;
    const tokensBefore = manager.getLeafEntry()?.id === tip ? tokensAtEnd : sessionTokens(manager, messages, hasEdits);
    if (tokensBefore === null || tokensBefore <= trigger) return;
    const projection = event.entries.length ? manager.buildSessionProjection() : { messages, entries };
    if (!claimAutomatic(projection, ctx)) return;
    reportOutcome(await reconstruct(projection, indexHistory(projection), ctx, { tokensBefore }));
  }

  function restore(ctx: ExtensionContext): void {
    clearRun();
    nativeRequest.clear();
    hasEdits = ctx.sessionManager.getBranch().some((entry) =>
      entry.type === "custom" && entry.customType === RECORD_TYPE && readRecord(entry.data) !== undefined,
    );
  }

  function planning(
    projection: HistoryProjection, rows: Row[], ctx: ExtensionContext, model: PlannerModel, instructions: string,
    requestRows = false,
  ) {
    const requestSettings = SettingsManager.inMemory(pi.getSettings());
    const blockImages = requestSettings.getBlockImages();
    const history = requestRows ? renderHistory(rows)
      : (hasEdits ? editedHistory.read(projection, rows) : projection.messages);
    const { prefixMode, summaryGuide } = settings;
    const native = prefixMode ? nativeRequest.forPlanning(ctx, model, history, blockImages)
      : { model, messages: providerMessages(history, blockImages) };
    const source = { ...native, prefixMode };
    return { history, source, requestSettings, buildPrompt: preparePlan(source, rows, instructions, summaryGuide) };
  }

  async function reconstruct(
    projection: HistoryProjection, rows: Row[], ctx: ExtensionContext,
    { tokensBefore, manual = false, instructions = "", request }: ReconstructionOptions,
  ): Promise<Reconstruction> {
    if (active) return { status: "unchanged" };
    if (!ctx.model) return { status: "failed", reason: "Select a model before reconstructing." };
    protectHistory(rows, settings.protectedMessages);
    if (!rows.some((row) => !row.protected)) return { status: "unchanged" };
    const model = ctx.model;
    const tip = historyTip(ctx.sessionManager);
    const run = startReconstruction(ctx, manual);
    active = run;
    const { controller } = run;
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
    try {
      const requestRows = request !== undefined;
      const { history, source, requestSettings, buildPrompt } = planning(projection, rows, ctx, model, instructions, requestRows);
      const before = requestRows || tokensBefore === null ? estimateEditedTokens(history, rows) : tokensBefore;
      let previous: PreviousAttempt | undefined;
      for (let attempt = 1; ; attempt++) {
        const prompt = buildPrompt(previous);
        if (!prompt) return { status: "failed", reason: PLAN_WINDOW_ERROR };
        const plan = await requestScript(ctx, source, signal, prompt, {
          settings: requestSettings,
          onRequest(prompt) {
            const label = previous ? "Asking for a new plan" : "Asking the model for an edit plan";
            const headline = `${label} (attempt ${attempt}/${MAX_PLAN_ATTEMPTS})…`;
            notice(headline, "info", requestDetail(prompt));
          },
        });
        signal.throwIfAborted();
        if (historyTip(ctx.sessionManager) !== tip || ctx.model !== model) {
          return { status: "cancelled", reason: "The conversation or model changed during planning. Run /reconstruct again." };
        }
        const { response } = plan;
        if (response) {
          pi.appendUsage({ kind: RECORD_TYPE, model: response.model, provider: response.provider, usage: response.usage });
        }
        let rejection: PlanRejection;
        if ("script" in plan) {
          const resolved = resolvePlan(plan.script, rows);
          if ("record" in resolved) {
            const { record, options } = resolved;
            const messages = renderHistory(rows, options);
            const tokensAfter = estimateEditedTokens(messages, rows, options.changes);
            if (tokensAfter < before) {
              record.script = plan.script;
              record.stats = { kept: rows.length - record.edits.length, tokensBefore: before, tokensAfter };
              if (before > 0) {
                record.stats.cacheHitRate = plan.response.usage.cacheRead / before;
              }
              pi.appendEntry(RECORD_TYPE, record);
              const checkpoint = ctx.sessionManager.getLeafEntry()!;
              if (record.summary !== undefined) {
                // Match the timestamp used when this tail summary is replayed from the saved record.
                messages[messages.length - 1].timestamp = Date.parse(checkpoint.timestamp);
              }
              editedHistory.remember(projection, messages, { tip: checkpoint.id, newTailSummary: !!record.summary, request });
              hasEdits = true;
              return { status: "applied", messages };
            }
            rejection = { reason: "The edit plan would not reduce the context size.", retry: true };
          } else {
            rejection = resolved;
          }
        } else {
          rejection = plan;
        }
        const detail: CardDetail | undefined = "script" in plan
          ? { kind: "script", text: plan.script }
          : response && replyDetail(response);
        const { reason } = rejection;
        if ("failed" in plan && plan.failed) return { status: "failed", reason, detail };
        if (!rejection.retry) return { status: "unchanged" };
        if (attempt === MAX_PLAN_ATTEMPTS) return { status: "failed", reason, detail };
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
    restore(ctx);
    settings = readSettings(pi, (message) => notice(message, "warning"));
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
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", () => {
    shuttingDown = true;
    clearRun();
    nativeRequest.stop();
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
      const projection = ctx.sessionManager.buildSessionProjection();
      const rows = indexHistory(projection);
      const tokensBefore = sessionTokens(ctx.sessionManager, projection.messages, hasEdits);
      reportOutcome(await reconstruct(projection, rows, ctx, { tokensBefore, manual: true, instructions: args.trim() }));
    },
  });
  registerHintPreview(pi, () => settings.protectedMessages,
    (projection, rows, ctx, model, args) => planning(projection, rows, ctx, model, args).buildPrompt());

  async function projectRequest(from: AgentMessage[], ctx: ExtensionContext): Promise<AgentMessage[] | undefined> {
    // A submitted user prompt permits one check. Tool turns and retries still
    // get the edited history, but never rearm the check.
    const mayTrigger = !settings.noMidRunTrigger || atUserStart;
    atUserStart = false;
    const trigger = mayTrigger ? threshold(settings.trigger, pi, ctx.model) : Infinity;
    const check = !active && trigger !== Infinity && !alreadyAttempted(ctx);
    const replay = hasEdits;
    if (!replay && !check) return;
    const tokensBefore = check ? sessionTokens(ctx.sessionManager, from, replay) : null;
    const needsPlan = tokensBefore !== null && tokensBefore > trigger;
    if (!replay && !needsPlan) return;
    if (replay && !needsPlan && editedHistory.canReuseRequest(ctx.sessionManager, from)) return editedHistory.request(from);
    const projection = ctx.sessionManager.buildSessionProjection();
    const plan = needsPlan && claimAutomatic(projection, ctx);
    if (!plan && !replay) return;
    const request = isDeepStrictEqual(projection.messages, from) ? undefined : from;
    const rows = request ? indexHistory(projection, request) : indexHistory(projection);
    if (!rows) {
      reportOutcome({ status: "failed", reason: HISTORY_SHAPE_ERROR });
      return;
    }
    if (plan) {
      const result = await reconstruct(projection, rows, ctx, { tokensBefore, request });
      if (result.status === "applied") return request ? result.messages : editedHistory.request(from);
      reportOutcome(result);
    }
    if (replay) {
      if (request) {
        const messages = renderHistory(rows);
        editedHistory.remember(projection, messages, { request });
        return messages;
      }
      editedHistory.read(projection, rows);
      return editedHistory.request(from);
    }
  }

  pi.on("context_with_system", async (event, ctx) => {
    const messages = await projectRequest(event.messages, ctx);
    if (settings.prefixMode) nativeRequest.expect(ctx, messages ?? event.messages);
    if (messages) return { messages };
  });
}
