/** Let Pi read a reconstruction checkpoint wherever it builds the active conversation. */

import { AgentSession, SessionManager, type ExtensionContext, type SessionEntry, type SessionProjection } from "@earendil-works/pi-coding-agent";
import type { AgentMessage, PrepareRequest } from "@earendil-works/pi-agent-core";
import { readCheckpoint, type Checkpoint } from "./checkpoint.ts";

type Manager = ExtensionContext["sessionManager"];
type HostEmit = (event: { type: "entry_appended"; entry: SessionEntry }) => void;
const hosts = new WeakMap<Manager, AgentSession>();
const enabled = new WeakSet<object>();
let installed = false;

export function readSessionMessages(view: SessionProjection): SessionProjection {
  const head = view.entries[0];
  const saved = readCheckpoint(head?.sourceEntry);
  if (saved) {
    const messages = view.messages;
    const prefix = saved.messages;
    const previous = head.messages.length;
    const size = messages.length + prefix.length - previous;
    if (size > messages.length) {
      messages.length = size;
    }
    messages.copyWithin(prefix.length, previous);
    messages.length = size;
    for (let i = 0; i < prefix.length; i++) {
      messages[i] = prefix[i];
    }
    head.messages = prefix;
  }
  return view;
}

export function captureSessions(): void {
  if (installed) {
    return;
  }
  const bind = AgentSession.prototype.bindExtensions;
  const project = SessionManager.prototype.buildSessionProjection;
  if (typeof bind !== "function" || typeof project !== "function" ||
      typeof SessionManager.prototype.appendCompaction !== "function" ||
      typeof AgentSession.prototype.refreshContext !== "function" ||
      typeof Reflect.get(AgentSession.prototype, "_emit") !== "function") {
    return;
  }
  installed = true;
  AgentSession.prototype.bindExtensions = function (bindings) {
    hosts.set(this.sessionManager, this);
    return bind.call(this, bindings);
  };
  // Pi's temporary managers for boundary previews share the same session header.
  SessionManager.prototype.buildSessionProjection = function () {
    const view = project.call(this);
    return view.entries[0]?.sourceEntry.type === "compaction" && enabled.has(this.getHeader()!)
      ? readSessionMessages(view) : view;
  };
}

export function bindSessionContext(
  manager: Manager, before: (signal?: AbortSignal) => Promise<void> | undefined,
  observe: (messages: AgentMessage[]) => void, onDispose: () => void,
) {
  const host = hosts.get(manager);
  const header = manager.getHeader();
  const prepare = host?.agent.prepareRequest;
  if (!host || !header || typeof prepare !== "function") {
    return;
  }
  enabled.add(header);
  const agent = host.agent;
  const dispose = host.dispose;
  const wrapped: PrepareRequest = async (request, signal) => {
    const planning = before(signal);
    if (planning) {
      await planning;
    }
    const prepared = await prepare.call(agent, request, signal);
    if (enabled.has(header)) {
      observe(prepared?.context?.messages ?? request.context.messages);
    }
    return prepared ?? undefined;
  };
  const release = () => {
    enabled.delete(header);
    if (agent.prepareRequest === wrapped) {
      agent.prepareRequest = prepare;
      host.refreshContext();
    }
    if (host.dispose === disposeBinding) {
      host.dispose = dispose;
    }
  };
  function disposeBinding() {
    onDispose();
    dispose.call(host);
  }
  agent.prepareRequest = wrapped;
  host.dispose = disposeBinding;
  host.refreshContext();
  return {
    release,
    save(data: Checkpoint) {
      const id = host.sessionManager.appendCompaction("", null, data.result.tokensBefore, data, true);
      host.refreshContext();
      const emit: HostEmit = Reflect.get(host, "_emit");
      emit.call(host, { type: "entry_appended", entry: host.sessionManager.getEntry(id)! });
    },
  };
}
