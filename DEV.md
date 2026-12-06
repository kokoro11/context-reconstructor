# Development

Run `bun install`, `bun run typecheck`, and `bun test`. The integration tests run Pi's SDK with a scripted local provider; they need no model credentials.

## Request and storage lifecycle

The entry point replaces native compaction by cancelling `session_before_compact`. `context_with_system` runs before the provider request, with the system and tool declarations already in the transcript. Pi's native compaction would rebuild the head, even with an extension-supplied summary.

`history.ts` verifies that the request still matches the branch projection before applying positional edits. Stable session entry and content block IDs bind the script to this history. The branch stores a sparse, versioned `custom` record of resolved edits per reconstruction. Replaying edits by ID avoids renumbering old records when earlier rows disappear; the position of each custom record anchors its optional tail summary.

`settings.ts` reads Pi's merged settings after binding the session. Both `/reconstruct` and automatic checks use `planner.ts`. It sends its own guide and a text index in a separate request, reads the Edit-Script from the model's reply, and records billed usage separately.

`request-context.ts` passes Pi's request options to the planner. It sets `cacheRetention: "none"` and generates a separate request session ID so planning does not share provider state with the agent turn. Pi's request retry policy handles transient provider failures separately from Edit-Script validation.

With `noMidRunTrigger` enabled, `before_agent_start` arms the first request for a new user prompt. Tool follow-ups and retries still replay edits. The isolated planner also checks at `agent_before_settle`, where the assistant reply and tool results are persisted and Pi has drained its continuations. It does not request a new agent turn.

`progress.ts` shows Pi's loader above the editor and handles Escape for the reconstruction alone. Automatic reconstruction uses Pi's normal message queue. The terminal prompt loop already waits for `/reconstruct`; concurrent SDK and RPC prompts wait at `input`, then resume through Pi unchanged. Manual reconstruction guards session and branch changes so pending input stays in its original conversation. Shutdown clears the loader and releases held input without sending it.

`transcript.ts` displays the planning request, retries, and edit outcomes in expandable cards. Only resolved edits are replayed. Notice entries are skipped when checking whether the history changed during planning, and Pi keeps them out of model requests.

Pi represents several indexed rows in one assistant message. `renderHistory` reuses unchanged messages and blocks and rebuilds only affected messages. `tool-history.ts` keeps complete exchanges native when possible. If a pair is split or its signed thinking changes, it records which calls or results to send as ordinary history, preserving their content and order without fabricating a tool reply. If that would reformat any protected or pre-`start` entry, the whole draft is rejected before it can be saved. If the edit record lands inside a tool exchange, its tail summary is indexed after the results so its user message does not split the exchange. The provider controls its own message encoding and cache policy.

For `THINK` token limits, `history.ts` uses reported reasoning usage when a response has exactly one thinking block. Otherwise it estimates from readable text; opaque payload bytes are provider metadata.

`metrics.ts` measures the indexed history before and after applying the resolved plan, including summary markup and reported hidden reasoning tokens. The saved edit record keeps this measurement for the result card as the conversation grows.

The SDK exposes compaction accounting for Pi's canonical session projection. It may show a different token count from the request-time projection; the extension's threshold is evaluated on the latter.

## Tree navigation

`session_before_tree` leaves ordinary switches alone. When Pi requests a summary and the source branch has reconstruction records, `tree.ts` replays the source projection and limits the summary input to entries Pi marked as departing. Row ownership keeps tail summaries attached to their edit records and excludes shared ancestors. An empty departure skips the model call.

Pi 1.8 consumes the same `entriesToSummarize` array after the hook. The extension replaces its in-memory contents, preserving untouched native summaries with their file lists. Pi still generates the summary, handles Escape and errors, records usage, and attaches the native `branch_summary` to the destination. Re-test this path when updating Pi. `session_tree` restores reconstruction state from the destination path; the source keeps its edit records.
