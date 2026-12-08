/** Show the manual planner's hint in chat without creating a session entry. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { indexHistory, protectHistory, type HistoryProjection, type Row } from "./history.ts";
import { PLAN_WINDOW_ERROR, type PlanPrompt } from "./planner.ts";
import type { PlannerModel } from "./request-context.ts";
import { plainText } from "./transcript.ts";

export function registerHintPreview(
  pi: ExtensionAPI, protectedMessages: () => ReadonlySet<string>,
  getPrompt: (projection: HistoryProjection, rows: Row[], ctx: ExtensionContext, model: PlannerModel, focus: string) => PlanPrompt | undefined,
): void {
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
      const projection = ctx.sessionManager.buildSessionProjection();
      const rows = indexHistory(projection);
      protectHistory(rows, protectedMessages());
      const prompt = getPrompt(projection, rows, ctx, model, args.trim());
      if (!prompt) {
        ctx.ui.notify(PLAN_WINDOW_ERROR, "warning");
        return;
      }
      // Pi renders info notices in dim text in the chat, outside the session transcript.
      if (prompt.hint) ctx.ui.notify(plainText(prompt.hint), "info");
    },
  });
}
