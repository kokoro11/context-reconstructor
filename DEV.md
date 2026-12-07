# Development

Run `bun install`, `bun run typecheck`, and `bun test`. The integration tests run Pi's SDK with a scripted local provider; they need no model credentials.

## Request and storage lifecycle

The entry point replaces native compaction by cancelling `session_before_compact`. `context_with_system` runs before the provider request, with the system and tool declarations already in the transcript. Pi's native compaction would rebuild the head, even with an extension-supplied summary.

`history.ts` verifies that the request still matches the branch projection before applying positional edits. Stable session entry and content block IDs bind the script to this history. The branch stores a sparse, versioned `custom` record of resolved edits per reconstruction. Replaying edits by ID avoids renumbering old records when earlier rows disappear. Range summaries use the last selected row's ID, including when that row is dropped; the position of each custom record anchors its optional tail summary.

With `noMidRunTrigger` enabled, `before_agent_start` arms the first request for a new user prompt. Tool follow-ups and retries still replay edits. The planner also checks at `agent_before_settle`, where the assistant reply and tool results are persisted and Pi has drained its continuations. It does not request a new agent turn.

`editor-progress.ts` uses Pi 1.8.0's compaction status slot in the editor border. It captures the TUI when Pi binds the extension context so the spinner can also run outside streaming. Re-test this slot when updating Pi. `progress.ts` handles Escape for reconstruction alone and sends a progress widget to RPC clients. Automatic reconstruction uses Pi's normal message queue. The terminal prompt loop already waits for `/reconstruct`; concurrent SDK and RPC prompts wait at `input`, then resume through Pi unchanged. Manual reconstruction guards session and branch changes so pending input stays in its original conversation. Shutdown clears the loader and releases held input without sending it.

`transcript.ts` displays the planning guide, hint, retries, and edit outcomes in expandable cards. The request card shows a count rather than storing a second copy of the conversation. Only resolved edits are replayed. Notice entries are skipped when checking whether the history changed during planning, and Pi keeps them out of model requests.

Pi represents several indexed rows in one assistant message. `renderHistory` reuses unchanged messages and blocks and rebuilds only affected messages. `tool-history.ts` keeps complete exchanges native when possible. If a pair is split or its signed thinking changes, it records which calls or results to send as ordinary history, preserving their content and order without fabricating a tool reply. If that would reformat any protected or pre-`start` entry, the whole draft is rejected before it can be saved. If the edit record lands inside a tool exchange, its tail summary is indexed after the results so its user message does not split the exchange. The provider controls its own message encoding and cache policy.

For `THINK` token limits, `history.ts` uses reported reasoning usage when a response has exactly one thinking block. Otherwise it estimates from readable text; opaque payload bytes are provider metadata.

`metrics.ts` measures the indexed history before and after applying the resolved plan, including summary markup and reported hidden reasoning tokens. The saved edit record keeps this measurement for the result card as the conversation grows.

The SDK exposes compaction accounting for Pi's canonical session projection. It may show a different token count from the request-time projection; the extension's threshold is evaluated on the latter.

## Planning requests

`settings.ts` reads Pi's merged settings after binding the session. Manual, automatic, and preview commands share the planning input builder. `planner.ts` budgets the complete conversation and formats the final user message. Retries use the same conversation and carry forward only the preceding draft and error. Planning usage is recorded separately; Pi's provider retry policy is independent of draft validation.

With `prefixMode` enabled, `native-request.ts` observes the Pi SDK's final transcript, routed model, and options at `ModelRuntime.streamSimple`, after context handlers and image filtering. The observer is scoped to the session ID and cleared on branch changes and shutdown. If the last prompt still matches the branch projection, planning reuses its native messages and appends newer conversation messages. When there is no matching prompt, it uses the branch's rendered messages. Re-test the private `ModelRegistry.runtime` access when updating Pi.

`request-context.ts` preserves the session key, cache retention, and provider payload hooks in prefix mode. It asks adapters to avoid updating their continuation state where supported. `cache-boundary.ts` keeps explicit Anthropic, compatible Chat Completions, and Bedrock cache markers on shared history. Adapters with implicit caching, including OpenAI Responses, manage their own boundaries. In isolated mode, `request-context.ts` sets `cacheRetention: "none"` and uses a new session ID. Neither mode runs the agent's tool loop.

## Tree checkpoints

`tree.ts` adapts the tree display in Pi 1.8.0. While the native selector opens, it gives valid edit records visible rows in the tree snapshot and keeps their IDs, positions, and labels. Pi handles selection by looking up the original record by ID. There are no extra entries to save or replay.

Re-test the display when updating Pi: the adapter relies on the private `showTreeSelector` method reading a fresh `getTree()` snapshot synchronously. Pi owns branch navigation and summarization. The extension restores request-time edits from the selected path at `session_tree`.
