# Development

Run `bun install`, `bun run typecheck`, and `bun test`. The integration tests run Pi's SDK with a scripted local provider; they need no model credentials.

## Request and storage lifecycle

The entry point replaces native compaction by cancelling `session_before_compact`. `context_with_system` runs before the provider request, with the system and tool declarations already in the transcript. Pi's native compaction would rebuild the head, even with an extension-supplied summary. In both modes, `/reconstruct` uses the isolated planner over the finalized session projection.

`history.ts` verifies that the request still matches the branch projection before applying positional edits. Stable session entry and content block IDs bind the script to this history. The branch stores a sparse, versioned `custom` record of resolved edits per reconstruction. Replaying edits by ID avoids renumbering old records when earlier rows disappear; the position of each custom record anchors its optional tail summary. The isolated planner keeps its hint and tool call out of the agent transcript and records billed usage separately.

`settings.ts` reads Pi's merged settings after binding the session. In tool mode, a stable system section carries the tool guide. The manual planner reuses the projected transcript with its system and tools, but takes no part in the agent loop; it interprets the plan directly. During an active run, `tool-mode.ts` holds the index in memory so the model can submit a raw script against the rows it saw, before the in-flight tool call is added. Pi then continues the same run with the edited context.

`request-context.ts` passes Pi's request options and image filtering to the isolated planner. It sets `cacheRetention: "none"` and generates a separate request session ID so planning does not share provider state with the agent turn. Pi's request retry policy handles transient provider failures separately from Edit-Script validation.

With `noMidRunTrigger` enabled, `before_agent_start` arms the first request for a new user prompt. Tool follow-ups and retries still replay edits. The isolated planner also checks at `agent_before_settle`, where the assistant reply and tool results are persisted and Pi has drained its continuations. It does not request a new agent turn.

`transcript.ts` displays progress, retries, and edit outcomes for both modes. Tool mode hides Pi's default call and result previews; `tool_execution_end` reports failures through the same cards, including calls rejected before execution. Manual planning progress shows the isolated request outside tool mode and only the appended planning input in tool mode. Only resolved edits are replayed. Notice entries are skipped when checking whether the history changed during planning, and Pi keeps them out of model requests.

Pi represents several indexed rows in one assistant message. `renderHistory` reuses unchanged messages and blocks and rebuilds only affected messages. `tool-history.ts` keeps complete exchanges native when possible. If a pair is split or its signed thinking changes, it records which calls or results to send as ordinary history, preserving their content and order without fabricating a tool reply. If that would reformat any protected or pre-`start` entry, the whole draft is rejected before it can be saved. If the edit record lands inside a tool exchange, its tail summary is indexed after the results so its user message does not split the exchange. The provider controls its own message encoding and cache policy.

For `THINK` token limits, `history.ts` uses reported reasoning usage when a response has exactly one thinking block. Otherwise it estimates from readable text; opaque payload bytes are provider metadata.

`metrics.ts` measures the indexed history before and after applying the resolved plan, including summary markup and reported hidden reasoning tokens. The saved edit record keeps this measurement for the result card as the conversation grows.

The SDK exposes compaction accounting for Pi's canonical session projection. It may show a different token count from the request-time projection; the extension's threshold is evaluated on the latter.
