/** Show editor or RPC progress, handle Escape and release queued input when reconstruction ends. */

import { InteractiveMode, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Key, Loader, matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui";

const KIND = "context-reconstructor";

class ReconstructionIndicator extends Loader {
  readonly kind = KIND;

  renderInBorder(width: number): string {
    return truncateToWidth(super.render(width + 2)[1]?.trim() ?? "", width, "");
  }

  renderSpinnerInBorder(width: number): string {
    return truncateToWidth(this.getRenderedIndicator(), width, "");
  }

  dispose(): void {
    this.stop();
  }
}

interface InteractiveHost {
  ui: TUI;
  editor: { embedWorkingStatus?: boolean; borderColor?: (text: string) => string };
  session: { isStreaming: boolean };
  activeStatusIndicator?: { kind: string };
  workingVisible: boolean;
  createExtensionUIContext(): ExtensionUIContext;
  showStatusIndicator(indicator: ReconstructionIndicator): void;
  clearStatusIndicator(kind: string): void;
  showWorkingStatusIndicator(): void;
}

const hostPrototype = InteractiveMode.prototype as unknown as Partial<Pick<
  InteractiveHost, "createExtensionUIContext" | "showStatusIndicator" | "clearStatusIndicator" | "showWorkingStatusIndicator"
>>;
const hosts = new WeakMap<ExtensionUIContext["setWorkingMessage"], InteractiveHost>();
let pendingBindings = 0;
let originalContext: InteractiveHost["createExtensionUIContext"];

function captureHost(this: InteractiveHost): ExtensionUIContext {
  const ui = originalContext.call(this);
  // Pi wraps the UI context when binding; the working-message function keeps its identity.
  hosts.set(ui.setWorkingMessage, this);
  return ui;
}

export function registerEditorProgress(pi: ExtensionAPI): void {
  // The public working-message API only shows a spinner during agent runs.
  if (pendingBindings === 0) {
    const createContext = hostPrototype.createExtensionUIContext;
    if (typeof createContext !== "function" ||
        typeof hostPrototype.showStatusIndicator !== "function" ||
        typeof hostPrototype.clearStatusIndicator !== "function" ||
        typeof hostPrototype.showWorkingStatusIndicator !== "function") {
      return;
    }
    originalContext = createContext;
    hostPrototype.createExtensionUIContext = captureHost;
  }
  pendingBindings++;
  const unsubscribe = pi.on("session_start", () => {
    unsubscribe();
    if (--pendingBindings === 0 && hostPrototype.createExtensionUIContext === captureHost) {
      hostPrototype.createExtensionUIContext = originalContext;
    }
  });
}

function color(host: InteractiveHost, theme: Theme, fallback: "accent" | "muted", text: string): string {
  const editor = host.editor;
  if (editor.embedWorkingStatus && editor.borderColor) return editor.borderColor(text);
  return theme.fg(fallback, text);
}

function showEditorProgress(ui: ExtensionUIContext, message: string) {
  const host = hosts.get(ui.setWorkingMessage);
  if (!host) return;
  const restoreWorking = host.activeStatusIndicator?.kind === "working";
  const indicator = new ReconstructionIndicator(host.ui, (text) => color(host, ui.theme, "accent", text),
    (text) => color(host, ui.theme, "muted", text), message);
  host.showStatusIndicator(indicator);
  host.ui.requestRender();
  return {
    hasOverlay: () => host.ui.hasOverlay(),
    close() {
      if (host.activeStatusIndicator !== indicator) return;
      if (restoreWorking && host.workingVisible && host.session.isStreaming) host.showWorkingStatusIndicator();
      else host.clearStatusIndicator(KIND);
      host.ui.requestRender();
    },
  };
}

const WIDGET = "context-reconstructor:progress";
const MESSAGE = "Reconstructing context…";

function showProgress(ctx: ExtensionContext, controller: AbortController): (() => void) | undefined {
  const { ui } = ctx;
  if (ctx.mode === "tui") {
    const progress = showEditorProgress(ui, `${MESSAGE} (Esc to cancel; messages wait)`);
    if (!progress) return;
    const unsubscribe = ui.onTerminalInput((data) => {
      if (!matchesKey(data, Key.escape) || progress.hasOverlay()) return;
      controller.abort();
      return { consume: true };
    });
    return () => {
      unsubscribe();
      progress.close();
    };
  }
  if (ctx.mode === "rpc") {
    ui.setWidget(WIDGET, [MESSAGE]);
    return () => ui.setWidget(WIDGET, undefined);
  }
}

export function startReconstruction(ctx: ExtensionContext, manual: boolean) {
  const controller = new AbortController();
  const hide = showProgress(ctx, controller);
  // Automatic reconstruction runs inside Pi's existing message queue.
  let releaseInput: ((resume: boolean) => void) | undefined;
  const inputReady = manual ? new Promise<boolean>((resolve) => { releaseInput = resolve; }) : undefined;
  return {
    controller,
    inputReady,
    close(resume: boolean) {
      hide?.();
      releaseInput?.(resume);
    },
  };
}
