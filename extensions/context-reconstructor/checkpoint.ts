/** Store reconstructed messages in Pi compaction entries and restore them in the active session view. */

import type { AgentMessage, PrepareRequest } from "@earendil-works/pi-agent-core";
import {
  AgentSession, SessionManager, type CustomEntry, type ExtensionContext, type SessionEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { saveLabels, restoreLabels, type SavedLabel } from "./history-markup.ts";

export const RECORD_TYPE = "context-reconstructor";
export const NOTICE_TYPE = "context-reconstructor:notice";

export interface ResultCard {
  script: string;
  warning?: string;
  kept: number;
  dropped: number;
  truncated: number;
  summaries: number;
  tokensBefore: number;
  tokensAfter: number;
  cacheHitRate?: number;
}

export interface Checkpoint {
  kind: typeof RECORD_TYPE;
  version: 1;
  messages: AgentMessage[];
  labels?: SavedLabel[];
  result: ResultCard;
}

export function checkpoint(messages: AgentMessage[], result: ResultCard): Checkpoint {
  const data: Checkpoint = { kind: RECORD_TYPE, version: 1, messages, labels: saveLabels(messages), result };
  checked.set(data, data);
  return data;
}

const checked = new WeakMap<object, Checkpoint | null>();

function isSavedMessage(message: AgentMessage): boolean {
  if (!message || typeof message !== "object" || typeof message.timestamp !== "number") {
    return false;
  }
  switch (message.role) {
    case "system":
    case "user":
    case "custom":
      return typeof message.content === "string" || Array.isArray(message.content);
    case "assistant":
      return Array.isArray(message.content) && !!message.usage && typeof message.stopReason === "string";
    case "toolResult":
      return Array.isArray(message.content) && typeof message.toolCallId === "string" && typeof message.toolName === "string";
    case "branchSummary":
    case "compactionSummary":
      return typeof message.summary === "string";
    case "bashExecution":
      return typeof message.command === "string" && typeof message.output === "string";
    default:
      return false;
  }
}

export function readCheckpoint(entry: SessionEntry | undefined): Checkpoint | undefined {
  if (entry?.type !== "compaction" || entry.firstKeptEntryId !== entry.id) {
    return;
  }
  const data = entry.details;
  if (!data || typeof data !== "object" || !("kind" in data) || data.kind !== RECORD_TYPE) {
    return;
  }
  const known = checked.get(data);
  if (known !== undefined) {
    return known ?? undefined;
  }
  const record = data as Partial<Checkpoint>;
  const result = record.result;
  if (record.version !== 1 || !Array.isArray(record.messages) || !record.messages.every(isSavedMessage) ||
      !result || typeof result.script !== "string" || !Number.isFinite(result.tokensBefore) ||
      !Number.isFinite(result.tokensAfter) || !Number.isFinite(result.kept) || !Number.isFinite(result.dropped) ||
      !Number.isFinite(result.truncated) || !Number.isFinite(result.summaries) ||
      (result.warning !== undefined && typeof result.warning !== "string")) {
    checked.set(data, null);
    return;
  }
  restoreLabels(record.messages, record.labels);
  checked.set(data, record as Checkpoint);
  return record as Checkpoint;
}

/** Adapt the native checkpoint to Pi's custom entry renderer without another saved entry. */
export function checkpointCard(entry: SessionEntry | undefined): CustomEntry<ResultCard> | undefined {
  if (entry?.type !== "compaction") {
    return;
  }
  const record = readCheckpoint(entry);
  if (record) {
    return { type: "custom", id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp, customType: RECORD_TYPE, data: record.result };
  }
}

type Manager = ExtensionContext["sessionManager"];
type HostEmit = (event: { type: "entry_appended"; entry: SessionEntry }) => void;
const hosts = new WeakMap<Manager, AgentSession>();
const enabled = new WeakSet<object>();
let installed = false;

function readSessionMessages(view: SessionProjection): SessionProjection {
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
