/** Apply Pi's provider settings to independent planning requests. */

import { uuidv7, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { SettingsManager, ExtensionContext } from "@earendil-works/pi-coding-agent";

export function planningOptions(ctx: ExtensionContext, settings: SettingsManager, signal: AbortSignal): SimpleStreamOptions {
  const provider = settings.getProviderRetrySettings();
  const idleTimeout = settings.getHttpIdleTimeoutMs();
  const thinkingLevel = ctx.thinkingLevel;
  return {
    signal,
    // Keep planning requests away from the active conversation's provider state.
    sessionId: uuidv7(),
    cacheRetention: "none",
    reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
    thinkingBudgets: settings.getThinkingBudgets(),
    transport: settings.getTransport(),
    timeoutMs: provider.timeoutMs ?? (idleTimeout === 0 ? 2147483647 : idleTimeout),
    websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
    maxRetries: provider.maxRetries,
    maxRetryDelayMs: provider.maxRetryDelayMs,
  };
}
