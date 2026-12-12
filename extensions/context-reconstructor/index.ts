/** Run reconstructions on command or before eligible Pi requests. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { bindSessionContext, captureSessions, NOTICE_TYPE, readCheckpoint, RECORD_TYPE } from "./checkpoint.ts";
import { indexHistory, sessionTokens, type Row } from "./history.ts";
import { evaluatePlan } from "./plan.ts";
import { MAX_PLAN_ATTEMPTS, PLAN_WINDOW_ERROR, preparePlan, requestScript, type PreviousAttempt } from "./planner.ts";
import { registerEditorProgress, startReconstruction } from "./progress.ts";
import { createRequestContext, type PlannerModel } from "./request-context.ts";
import { DEFAULT_SETTINGS, readSettings, threshold } from "./settings.ts";
import {
  bindCheckpointView, registerHintPreview, registerTranscript, replyDetail, requestDetail, type CardDetail,
} from "./transcript.ts";

type ReconstructionOptions = {
  tokensBefore: number;
  mode: "manual" | "automatic";
  instructions?: string;
  signal?: AbortSignal;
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
  const notice = registerTranscript(pi);
  registerEditorProgress(pi);
  const requests = createRequestContext(pi);
  let binding: ReturnType<typeof bindSessionContext>;
  let releaseView: (() => void) | undefined;
  let active: ReturnType<typeof startReconstruction> | undefined;
  let shuttingDown = false;
  let atUserStart = false;
  let lastAttempt: { entryId: string; tip: string; model: ExtensionContext["model"] } | undefined;
  let settings = DEFAULT_SETTINGS;

  function restore(): void {
    const run = active;
    active = undefined;
    if (run) {
      run.controller.abort();
      run.close(false);
    }
    atUserStart = false;
    lastAttempt = undefined;
    requests.clear();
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

  function claimAutomatic(entries: SessionProjection["entries"], ctx: ExtensionContext): boolean {
    // Use the original conversation position so applying an edit doesn't rearm the same attempt.
    const latest = entries.findLast(({ messages }) => messages.some(isConversationMessage))?.sourceEntry.id;
    if (!latest) return false;
    const tip = ctx.sessionManager.getLeafEntry()!.id;
    if (lastAttempt?.entryId === latest && lastAttempt.model === ctx.model) {
      lastAttempt.tip = tip;
      return false;
    }
    lastAttempt = { entryId: latest, tip, model: ctx.model };
    return true;
  }

  function shutdown(): void {
    shuttingDown = true;
    restore();
    requests.stop();
    binding?.release();
    binding = undefined;
    releaseView?.();
    releaseView = undefined;
  }

  function planning(
    history: AgentMessage[], rows: Row[], ctx: ExtensionContext, model: PlannerModel, instructions: string,
  ) {
    const requestSettings = SettingsManager.inMemory(pi.getSettings());
    const source = requests.forPlanning(ctx, model, history, requestSettings, settings.prefixMode);
    return { source, requestSettings, buildPrompt: preparePlan(source, rows, instructions, settings.summaryGuide) };
  }

  function fail(reason: string, detail?: CardDetail): void {
    notice(`Reconstruction failed: ${reason}`, "error", detail);
  }

  async function reconstruct(messages: AgentMessage[], ctx: ExtensionContext, options: ReconstructionOptions): Promise<void> {
    const model = ctx.model;
    if (!model) {
      return fail("Select a model before reconstructing.");
    }
    const { tokensBefore, mode, instructions = "" } = options;
    const rows = indexHistory(messages, settings.protectedMessages);
    if (rows.every((row) => row.protected)) {
      return;
    }
    const tip = historyTip(ctx.sessionManager);
    const run = startReconstruction(ctx, mode === "manual");
    active = run;
    const { controller } = run;
    const parentSignal = options.signal ?? ctx.signal;
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
    try {
      const { source, requestSettings, buildPrompt } = planning(messages, rows, ctx, model, instructions);
      let previous: PreviousAttempt | undefined;
      for (let attempt = 1; ; attempt++) {
        const prompt = buildPrompt(previous);
        if (!prompt) {
          return fail(PLAN_WINDOW_ERROR);
        }
        signal.throwIfAborted();
        const label = previous ? "Asking for a new plan" : "Asking the model for an edit plan";
        notice(`${label} (attempt ${attempt}/${MAX_PLAN_ATTEMPTS})…`, "info", requestDetail(prompt));
        const plan = await requestScript(ctx, source, signal, prompt, requestSettings);
        signal.throwIfAborted();
        if (historyTip(ctx.sessionManager) !== tip || ctx.model !== model) {
          return notice("The conversation or model changed during planning. Run /reconstruct again.");
        }
        const { response } = plan;
        pi.appendUsage({ kind: RECORD_TYPE, model: response.model, provider: response.provider, usage: response.usage });
        const result = "script" in plan ? evaluatePlan(plan.script, rows, tokensBefore, response.usage.cacheRead) : plan;
        if (!("reason" in result)) {
          return binding!.save(result);
        }
        const { reason, retry } = result;
        if (!retry && "script" in plan) {
          return;
        }
        const detail: CardDetail | undefined = "script" in plan ? { kind: "script", text: plan.script } : replyDetail(response);
        if (!retry || attempt === MAX_PLAN_ATTEMPTS) {
          return fail(reason, detail);
        }
        notice(`Attempt ${attempt}/${MAX_PLAN_ATTEMPTS} rejected: ${reason}`, "error", detail);
        previous = { reason, draft: "script" in plan ? plan.script : plan.draft };
      }
    } catch (error) {
      if (!shuttingDown) {
        return signal.aborted ? notice("Reconstruction was cancelled.") : fail(error instanceof Error ? error.message : String(error));
      }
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
      if (settings.prefixMode) {
        requests.expect(ctx, messages);
      }
    }, shutdown);
    if (!binding) {
      notice("This Pi installation cannot read reconstruction checkpoints.", "warning");
      return;
    }
    if (ctx.mode === "tui") releaseView = bindCheckpointView(ctx.sessionManager);
    if (settings.prefixMode) {
      requests.start(ctx);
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
      const { messages } = ctx.sessionManager.buildSessionProjection();
      const tokensBefore = sessionTokens(ctx.sessionManager, messages);
      await reconstruct(messages, ctx, { mode: "manual", tokensBefore, instructions: args.trim() });
    },
  });
  registerHintPreview(pi, (ctx, model, focus) => {
    const { messages } = ctx.sessionManager.buildSessionProjection();
    return planning(messages, indexHistory(messages, settings.protectedMessages), ctx, model, focus).buildPrompt();
  });

  function beforeRequest(ctx: ExtensionContext, signal?: AbortSignal) {
    const mayTrigger = !settings.noMidRunTrigger || atUserStart;
    atUserStart = false;
    if (!mayTrigger || active || signal?.aborted) return;
    const trigger = threshold(settings.trigger, pi, ctx.model);
    if (trigger === Infinity || alreadyAttempted(ctx)) return;
    const manager = ctx.sessionManager;
    let projected: SessionProjection | undefined;
    const tokensBefore = sessionTokens(manager, () => (projected ??= manager.buildSessionProjection()).messages);
    if (tokensBefore <= trigger) return;
    const { entries, messages } = projected ?? manager.buildSessionProjection();
    if (claimAutomatic(entries, ctx)) {
      return reconstruct(messages, ctx, { mode: "automatic", tokensBefore, signal });
    }
  }
}
