/** Give Pi's native tree summarizer the reconstructed view of the branch being left. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { indexHistory, renderHistory, type Row } from "./history.ts";

export function projectBranchSummaryInput(departing: SessionEntry[], projection: SessionProjection): void {
  const departingIds = new Set<string>();
  for (const entry of departing) departingIds.add(entry.id);

  const rows: Row[] = [];
  const summaries = new Map<AgentMessage, SessionEntry>();
  for (const row of indexHistory(projection)) {
    const entry = row.sourceEntry;
    if (!entry || !departingIds.has(entry.id) || row.role === "SYSTEM") continue;
    // Pi skips native tool results for tree summaries. Detached results are ordinary history.
    if (row.role === "TOOLRESULT" && !row.detached) continue;
    rows.push(row);
    if (entry.type === "branch_summary" || entry.type === "compaction") {
      summaries.set(row.message, entry);
    }
  }

  const messages = renderHistory(rows);
  const timestamp = departing[departing.length - 1].timestamp;
  // Pi 1.8 consumes this same list after session_before_tree. Only its in-memory
  // input changes; Pi still owns cancellation, the model call, and the saved summary.
  departing.length = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    departing.push(summaries.get(message) ?? {
      type: "message", id: `projected-${i}`, parentId: null, timestamp, message,
    });
  }
}
