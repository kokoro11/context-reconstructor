/** Supply saved reconstruction estimates to Pi 1.8.0's native terminal footer. */

import { AgentSession, VERSION, type ContextUsage, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkpointTokens } from "./session-size.ts";

type Manager = ExtensionContext["sessionManager"];
const sessions = new WeakMap<Manager, number>();
let bindings = 0;
let releaseUsage: () => void;

function installContextUsage(): () => void {
  const host = AgentSession.prototype;
  const nativeUsage = host.getContextUsage;
  function contextUsage(this: AgentSession): ContextUsage | undefined {
    if (sessions.has(this.sessionManager)) {
      const tokens = checkpointTokens(this.sessionManager);
      if (tokens !== null) {
        const model = this.routedModel?.model ?? this.model;
        if (model && model.contextWindow > 0) {
          return { tokens, contextWindow: model.contextWindow, percent: tokens / model.contextWindow * 100 };
        }
      }
    }
    return nativeUsage.call(this);
  }
  host.getContextUsage = contextUsage;
  return () => {
    if (host.getContextUsage === contextUsage) host.getContextUsage = nativeUsage;
  };
}

export function registerFooterContext(pi: ExtensionAPI): void {
  // Pi's public footer API replaces the whole footer. Keep the native footer,
  // whose cached stats refresh automatically when the branch leaf changes.
  if (VERSION !== "1.8.0") return;
  let manager: Manager | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    manager = ctx.sessionManager;
    if (bindings++ === 0) releaseUsage = installContextUsage();
    sessions.set(manager, (sessions.get(manager) ?? 0) + 1);
  });
  pi.on("session_shutdown", () => {
    if (!manager) return;
    const remaining = sessions.get(manager)! - 1;
    if (remaining) sessions.set(manager, remaining);
    else sessions.delete(manager);
    manager = undefined;
    if (--bindings === 0) releaseUsage();
  });
}
