/** Show the manual planner's hint in chat without creating a session entry. */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { indexHistory, protectHistory } from "./history.ts";
import { PLAN_WINDOW_ERROR, preparePlan } from "./planner.ts";
import type { ReconstructorSettings } from "./settings.ts";
import { plainText } from "./transcript.ts";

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
      const buildPrompt = preparePlan(model, rows, args.trim(), {
        summaryGuide, blockImages: pi.getSettings().images?.blockImages,
      });
      const prompt = buildPrompt();
      if (!prompt) {
        ctx.ui.notify(PLAN_WINDOW_ERROR, "warning");
        return;
      }
      // Pi renders info notices in dim text in the chat, outside the session transcript.
      if (prompt.hint) ctx.ui.notify(plainText(prompt.hint), "info");
    },
  });
}
