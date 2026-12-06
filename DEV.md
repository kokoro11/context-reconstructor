# Development

Run `bun install`, `bun run typecheck`, and `bun test`. The integration tests run Pi's SDK with a scripted local provider; they need no model credentials.

## Request and storage lifecycle

The entry point replaces native compaction by cancelling `session_before_compact`. `context_with_system` runs before the provider request, with the system and tool declarations already in the transcript. Pi's native compaction would rebuild the head, even with an extension-supplied summary. Outside tool mode, `/reconstruct` uses the isolated planner over the finalized session projection.

`history.ts` verifies that the request still matches the branch projection before applying positional edits. Stable session entry and content block IDs bind the script to this history. The branch stores a sparse, versioned `custom` record of resolved edits per reconstruction. Replaying edits by ID avoids renumbering old records when earlier rows disappear; the position of each custom record anchors its optional tail summary. The isolated planner keeps its hint and tool call out of the agent transcript and records billed usage separately.

`settings.ts` reads Pi's merged settings after binding the session. In tool mode, `tool-mode.ts` registers the tool once and binds each script to the index returned by the previous tool call. The index starts from the model's last projected request, before the model's in-flight tool call enters the transcript. Pi stores the tool exchange normally. A stable system section carries the tool guide. Threshold reminders are injected into the request projection; `/reconstruct` sends a custom message to start an ordinary turn. Both reminder cards display just the reminder text.

With `noMidRunTrigger` enabled, `before_agent_start` arms the first request for a new user prompt. Tool follow-ups and retries still replay edits. The isolated planner also checks at `agent_before_settle`, where the assistant reply and tool results are persisted and Pi has drained its continuations. It does not request a new agent turn.

`transcript.ts` displays edit records and notices as Pi chat cards. `planner.ts` passes the same normalized transcript to the progress card and the model registry, including on retries. Only resolved edits are replayed. Notice entries are skipped when checking whether the history changed during planning, and Pi keeps them out of model requests.

Pi represents several indexed rows in one assistant message. `renderHistory` reuses unchanged messages and blocks and rebuilds only affected messages. `tool-history.ts` keeps complete exchanges native when possible. If a pair is split or its signed thinking changes, it records which calls or results to send as ordinary history, preserving their content and order without fabricating a tool reply. If that would reformat any protected or pre-`start` entry, the whole draft is rejected before it can be saved. The provider controls its own message encoding and cache policy.

For `THINK` token limits, `history.ts` uses reported reasoning usage when a response has exactly one thinking block. Otherwise it estimates from readable text; opaque payload bytes are provider metadata.

The SDK exposes compaction accounting for Pi's canonical session projection. It may show a different token count from the request-time projection; the extension's threshold is evaluated on the latter.
