/** Show the manual planner's hint in a temporary, read-only overlay. */

import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, Text } from "@earendil-works/pi-tui";
import { indexHistory, protectHistory } from "./history.ts";
import { buildPlanPrompt } from "./planner.ts";
import type { ReconstructorSettings } from "./settings.ts";
import { plainText } from "./transcript.ts";

function viewHint(ui: ExtensionUIContext, hint: string): Promise<void> {
  return ui.custom<void>((tui, theme, _keybindings, done) => {
    const background = (line: string) => theme.bg("customMessageBg", line);
    const body = new Text(plainText(hint), 1, 0, background);
    const footer = new Text(theme.fg("muted", "Esc close · ↑/↓ scroll · PgUp/PgDn page"), 1, 0, background);
    let offset = 0;
    let page = 1;
    let last = 0;
    return {
      render(width) {
        const lines = body.render(width);
        page = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 1);
        last = Math.max(0, lines.length - page);
        offset = Math.min(offset, last);
        return [...lines.slice(offset, offset + page), footer.render(width)[0]];
      },
      handleInput(data) {
        if (matchesKey(data, Key.escape)) return done();
        if (matchesKey(data, Key.up)) offset = Math.max(0, offset - 1);
        else if (matchesKey(data, Key.down)) offset = Math.min(last, offset + 1);
        else if (matchesKey(data, Key.pageUp)) offset = Math.max(0, offset - page);
        else if (matchesKey(data, Key.pageDown)) offset = Math.min(last, offset + page);
        else return;
        tui.requestRender();
      },
      invalidate() {
        body.invalidate();
        footer.invalidate();
      },
    };
  }, { overlay: true, overlayOptions: { width: "90%" } });
}

export function registerHintPreview(pi: ExtensionAPI, getSettings: () => ReconstructorSettings): void {
  pi.registerCommand("reconstruct-ctx", {
    description: "Preview the current compaction hint without saving or sending it",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("The compaction hint preview requires Pi's interactive terminal.", "info");
        return;
      }
      const model = ctx.model;
      if (!model) {
        ctx.ui.notify("Select a model to preview its compaction hint.", "info");
        return;
      }
      const { protectedMessages, summaryGuide } = getSettings();
      const rows = indexHistory(ctx.sessionManager.buildSessionProjection());
      protectHistory(rows, protectedMessages);
      const prompt = buildPlanPrompt(model, rows, args.trim(), { summaryGuide });
      if (!prompt) {
        ctx.ui.notify("The history index exceeds the model's context window.", "warning");
        return;
      }
      await viewHint(ctx.ui, prompt.input);
    },
  });
}
