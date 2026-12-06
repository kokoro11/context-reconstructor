/** Show reconstruction progress without taking focus away from Pi's editor. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { showEditorProgress } from "./editor-progress.ts";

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
