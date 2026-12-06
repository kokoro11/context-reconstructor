/** Show reconstruction progress without taking focus away from Pi's editor. */

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, Loader, matchesKey, type TUI } from "@earendil-works/pi-tui";

const WIDGET = "context-reconstructor:progress";
const MESSAGE = "Reconstructing context…";

class ReconstructionLoader extends Loader {
  constructor(tui: TUI, theme: Theme, private readonly unsubscribe: () => void) {
    super(tui, (spinner) => theme.fg("accent", spinner), (message) => theme.fg("muted", message),
      `${MESSAGE} (Esc to cancel; messages wait)`);
  }

  dispose(): void {
    this.unsubscribe();
    this.stop();
  }
}

function showProgress(ctx: ExtensionContext, controller: AbortController): (() => void) | undefined {
  const { ui } = ctx;
  if (ctx.mode === "tui") {
    ui.setWidget(WIDGET, (tui, theme) => {
      const unsubscribe = ui.onTerminalInput((data) => {
        if (!matchesKey(data, Key.escape) || tui.hasOverlay()) return;
        controller.abort();
        return { consume: true };
      });
      return new ReconstructionLoader(tui, theme, unsubscribe);
    });
    return () => ui.setWidget(WIDGET, undefined);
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
