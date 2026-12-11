/** Reuse Pi's most recent provider-facing transcript and request options within the same session. */

import {
  getInitialSystemMessage, normalizeContext, toToolDeclaration, type Context, type Message, type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { sentCacheMessages, supportsExplicitBoundary, type CacheMessages } from "./cache-boundary.ts";
import { providerMessages, providerPrefixEnd, type PlannerModel } from "./request-context.ts";

type Observe = (model: PlannerModel, context: Context, options: ModelsSimpleStreamOptions) => ModelsSimpleStreamOptions;
type Watch = { stop(): void; sessions: Map<string, Observe> };
const watchers = new WeakMap<ModelRuntime, Watch>();

function watchRuntime(ctx: ExtensionContext, observe: Observe): () => void {
  // Pi 1.8 routes the agent directly through the runtime behind the registry.
  const { runtime } = ctx.modelRegistry as unknown as { runtime?: ModelRuntime };
  if (!runtime) return () => {};
  let watch = watchers.get(runtime);
  if (!watch) {
    const sessions = new Map<string, Observe>();
    const original = runtime.streamSimple;
    const hadOwnStream = Object.hasOwn(runtime, "streamSimple");
    const stream: ModelRuntime["streamSimple"] = function (this: ModelRuntime, model, context, options) {
      const observe = options?.sessionId && !options.disableContinuation && sessions.get(options.sessionId);
      return original.call(this, model, context, observe ? observe(model, context, options) : options);
    };
    runtime.streamSimple = stream;
    watch = { sessions, stop() {
      if (runtime.streamSimple === stream) {
        if (hadOwnStream) runtime.streamSimple = original;
        else Reflect.deleteProperty(runtime, "streamSimple");
      }
      watchers.delete(runtime);
    } };
    watchers.set(runtime, watch);
  }
  const id = ctx.sessionManager.getSessionId();
  const { sessions, stop } = watch;
  sessions.set(id, observe);
  return () => {
    sessions.delete(id);
    if (!sessions.size) stop();
  };
}

type Expected = {
  selected: ExtensionContext["model"];
  thinkingLevel: ExtensionContext["thinkingLevel"];
  messages: AgentMessage[];
};
type Snapshot = Expected & {
  model: PlannerModel;
  actual: Message[];
  messageCount: number;
  options: ModelsSimpleStreamOptions;
  cache?: CacheMessages;
};

export function createNativeRequest(pi: ExtensionAPI) {
  let expected: Expected | undefined;
  let last: Snapshot | undefined;
  let stop: (() => void) | undefined;

  return {
    start(ctx: ExtensionContext) {
      stop = watchRuntime(ctx, (model, context, options) => {
        if (!expected) return options;
        // The outgoing cache can grow after this request; retain the length that was actually sent.
        const snapshot: Snapshot = {
          ...expected, model, actual: normalizeContext(context).messages, messageCount: expected.messages.length, options, cache: undefined,
        };
        expected = undefined;
        last = snapshot;
        if (!supportsExplicitBoundary(model.api)) return options;
        return { ...options, async onPayload(payload, model) {
          const actual = await options.onPayload?.(payload, model) ?? payload;
          snapshot.cache = sentCacheMessages(model.api, actual);
          return actual;
        } };
      });
    },
    expect(ctx: ExtensionContext, messages: AgentMessage[]) {
      expected = { selected: ctx.model, thinkingLevel: ctx.thinkingLevel, messages };
    },
    clear() {
      expected = last = undefined;
    },
    stop() {
      expected = last = undefined;
      stop?.();
      stop = undefined;
    },
    forPlanning(ctx: ExtensionContext, model: PlannerModel, history: AgentMessage[], blockImages: boolean) {
      const snapshot = last?.selected === model && last.thinkingLevel === ctx.thinkingLevel ? last : undefined;
      if (snapshot) {
        const end = providerPrefixEnd(snapshot.messages, history, blockImages, snapshot.messageCount);
        if (end >= 0) {
          return {
            model: snapshot.model,
            messages: providerMessages(history.slice(end), blockImages, snapshot.actual),
            options: snapshot.options,
            cache: snapshot.cache,
          };
        }
      }
      let messages = providerMessages(history, blockImages);
      if (!getInitialSystemMessage(messages)) {
        // Some imported sessions have no recorded prompt or tools yet.
        const tools = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
        const declarations = pi.getActiveTools().map((name) => toToolDeclaration(tools.get(name)!));
        messages = normalizeContext({ systemPrompt: ctx.getSystemPrompt(), tools: declarations, messages }).messages;
      }
      return { model: snapshot?.model ?? model, messages, options: snapshot?.options, cache: snapshot?.cache };
    },
  };
}
