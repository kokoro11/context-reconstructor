# Development

For installation and commands, start with [README.md](README.md).

## Checks

From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun pm pack --dry-run
```

The integration tests run Pi's SDK with a scripted local provider; they need no model credentials. `tests/fixture.ts` isolates settings, authentication paths, and sessions under `.temp/`, registers the extension, and renders its conversation cards.

| Change | Relevant tests |
| --- | --- |
| Parsing, protection, images, summaries, and tool history | `tests/protocol.test.ts` |
| Requests, retries, persistence, branch replay, cards, and preview | `tests/pi.test.ts`, `tests/edited-history.test.ts` |
| Planning history and shared acceptance rules across reconstruction modes | `tests/reconstruction-modes.test.ts` |
| Context sizing and bounded tool previews | `tests/token-size.test.ts` |
| Trigger timing, settings, and protected-message selectors | `tests/settings.test.ts` |
| Shared planning history and cache reuse | `tests/prefix-mode.test.ts` |
| Serialized Anthropic and OpenAI Responses requests | `tests/prefix-wire.test.ts` |
| Queued input, Escape, and status restoration | `tests/progress.test.ts` |
| Native context percentage after reconstruction | `tests/footer.test.ts` |
| Checkpoints and native tree navigation | `tests/tree.test.ts` |

Use these cases as behavior specifications. When adding behavior, exercise it through the parser, rendered history, or Pi session rather than asserting source text or documentation headings.

For an interactive check, run `pi -e .`. In an existing conversation, exercise `/reconstruct`, `/reconstruct-ctx`, expanded result cards, Escape during planning, and `/tree` navigation. This check uses the model configured in Pi and can incur provider charges.

## Architecture

```text
Pi branch + outgoing request
  → history.ts: index and replay existing edits
  → edited-history.ts: retain the rendered active branch
  → planner.ts: request an Edit-Script
  → script.ts / plan.ts: validate and resolve edits
  → index.ts: append a branch-local record
  → token-size.ts: measure the accepted result
  → history.ts / edited-history.ts: serve later requests
```

The script format is documented in [Edit-Script](docs/edit-script.md), and user-facing options in [Settings](docs/settings.md). `AGENTS.md` routes changes to their source files and tests.

## Request and storage lifecycle

The entry point replaces native compaction by cancelling `session_before_compact`. `context_with_system` runs before the provider request, with the system and tool declarations already in the transcript. Pi's native compaction would rebuild the head, even with an extension-supplied summary.

`history.ts` binds request entries to the branch projection by count and ordered message and assistant-block types. A structural mismatch stops that reconstruction before any planning attempts. Stable session entry IDs and block positions bind the script to this history. The branch stores a sparse, versioned `custom` record of resolved edits per reconstruction. Replaying edits by ID avoids renumbering old records when earlier rows disappear. Range summaries use the last selected row's ID, including when that row is dropped; the position of each custom record anchors its optional tail summary.

With `noMidRunTrigger` enabled, `before_agent_start` arms the first request for a new user prompt. Tool follow-ups and retries still replay edits. Before checking tokens, the extension compares recent saved entries to the last automatic attempt; an unchanged conversation and model skip another plan without projecting the branch. `agent_end` reads saved usage and subscribes to `agent_before_settle` only when the threshold is exceeded. Pi builds full branch previews for that event, so short replies skip the previews. The one-shot handler validates the settled history after Pi drains continuations; it does not request a new agent turn. A new low-level run gets its own check, and `agent_settled` releases any unused subscription.

`editor-progress.ts` uses Pi's compaction status slot in the editor border when the private UI and status methods are available. It captures the TUI when Pi binds the extension context so the spinner can also run outside streaming. `progress.ts` handles Escape for reconstruction alone and sends a progress widget to RPC clients. Automatic reconstruction uses Pi's normal message queue. The terminal prompt loop already waits for `/reconstruct`; concurrent SDK and RPC prompts wait at `input`, then resume through Pi unchanged. Manual reconstruction guards session and branch changes so pending input stays in its original conversation. Shutdown clears the loader and releases held input without sending it.

`transcript.ts` displays the planning guide, hint, retries, and edit outcomes in expandable cards. The request card shows a count rather than storing a second copy of the conversation. Only resolved edits are replayed. Notice entries are skipped when checking whether the history changed during planning, and Pi keeps them out of model requests.

`preview.ts` uses the same planner input builder for `/reconstruct-ctx`. It displays only the index through a terminal notice, without appending entries or sending a model request. `transcript.ts` strips terminal control characters before displaying model-supplied text.

`settings.ts` validates [protected-message selectors](docs/settings.md#protected-messages). Reconstruction and `/reconstruct-ctx` both call `protectHistory` in `history.ts` before building the hint. Assistant selectors that distinguish replies use the source message's `stopReason`; tool selectors match indexed calls and results even if replay sends them as ordinary history. The protected flags are used to display the hint and validate edits for the current plan.

Pi represents several indexed rows in one assistant message. `renderHistory` reuses unchanged messages and blocks and rebuilds only affected messages. `plan.ts` passes affected row positions to `tool-history.ts` so it pairs calls and results only in exchanges touched by a draft. If a pair is split or its signed thinking changes, it records which calls or results to send as ordinary history, preserving their content and order without fabricating a tool reply. `history-markup.ts` formats these blocks and escapes literal closing tags in their text. If conversion would reformat any protected or pre-`start` entry, the whole draft is rejected before it can be saved. If the edit record lands inside a tool exchange, its tail summary is indexed after the results so its user message does not split the exchange. The provider controls its own message encoding and cache policy.

For `THINK` token limits, `history.ts` uses reported reasoning usage when a response has exactly one thinking block. Otherwise it estimates from readable text; opaque payload bytes are provider metadata.

`history.ts` reads recent session entries for the starting count. It uses the newest valid assistant usage or reconstruction checkpoint and adds messages since then. Before any usage exists, it estimates the messages without asking Pi to build a session view. An intervening native edit or compaction invalidates an older count. `index.ts` renders each valid draft once, estimates the result including summary markup and reported hidden reasoning tokens, and saves the counts for the card and tree. `history.ts` validates each in-memory record once and shares the result across replay, token sizing, and display.

`footer-context.ts` wraps `AgentSession.getContextUsage()` for bound terminal sessions. When a reconstruction checkpoint is newer than the latest valid reply, it returns unknown usage, matching Pi's built-in compaction. The footer never uses the checkpoint's token estimate. New usage, native edits, and compaction return control to Pi.

`edited-history.ts` keeps one rendered snapshot of the active branch. An exact payload match allows reuse and reads only newer entries from the session. A request with changed contents but matching structure replaces this snapshot with its rendered view. Static planning and previews rebuild any snapshot that has been handed to a request from saved history. Ordinary tool results append directly; a result or system update that belongs before a deferred summary falls back to replay. Older context edits and native compaction also invalidate the fast path. Branch changes and shutdown clear the snapshot.

Requests send the cached list itself. A view built from saved history adopts Pi's copies of unchanged messages in place before its first request. Later in-place changes to the list or its contents can affect requests that reuse it but leave the saved conversation intact.

## Planning requests

`settings.ts` reads Pi's merged settings after binding the session. Manual, automatic, and preview commands share the planning input builder. `planner.ts` budgets the complete conversation and formats the final user message. Retries use the same conversation and carry forward only the preceding draft and error. They reuse the rendered hint when it fits and shorten previews under the same row headings when space runs short. Planning usage is recorded separately; Pi's provider retry policy is independent of draft validation.

Request-time planning indexes the incoming messages before rendering prior edits. After-reply planning, `/reconstruct`, and preview index the saved branch. Both reconstruction modes apply the same size check. When request contents differ, the comparison estimates the starting size from the rendered request rather than using the saved branch's count.

`json-shape.ts` measures tool JSON without generating the serialized body and stops previews at their requested length. The planning budget and hint rows share measured lengths across retries. Numeric truncation of tool arguments uses `json-truncate.ts`: reserve space for the JSON structure, share the remaining escaped UTF-8 bytes among string values, and fall back to a plain byte prefix if the structure does not fit.

With `prefixMode` enabled, `native-request.ts` observes the Pi SDK's final transcript, routed model, and options at `ModelRuntime.streamSimple`, after context handlers and image filtering. The observer is scoped to the session ID and cleared on branch changes and shutdown. Planning compares the last prompt's raw input to the current history, bounded by the message count at the time of the call so newer entries added to the cache are still included. On a match it reuses the sent prefix and converts only newer messages, with Pi's current image setting applied to the result. Without a match it converts the branch's rendered history. Re-test the private `ModelRegistry.runtime` access when updating Pi.

`request-context.ts` preserves the session key, cache retention, and provider payload hooks in prefix mode. It asks adapters to avoid updating their continuation state where supported. `cache-boundary.ts` keeps explicit Anthropic, compatible Chat Completions, and Bedrock cache markers on shared history. Adapters with implicit caching, including OpenAI Responses, manage their own boundaries. In isolated mode, `request-context.ts` sets `cacheRetention: "none"` and uses a new session ID. Neither mode runs the agent's tool loop.

## Tree checkpoints

`tree.ts` adapts the tree display when Pi provides `showTreeSelector`. While the native selector opens, it gives valid edit records visible rows in the tree snapshot and keeps their IDs, positions, and labels. Pi handles selection by looking up the original record by ID. There are no extra entries to save or replay.

Re-test the display when updating Pi: the adapter relies on the private `showTreeSelector` method reading a fresh `getTree()` snapshot synchronously. Pi owns branch navigation and summarization. The extension restores request-time edits from the selected path at `session_tree`.

## Pi upgrades

Development dependencies pin the host packages to the tested Pi version. Published peer dependencies use `*` because Pi supplies those packages when loading extensions.

Before changing the tested version, run the full suite and inspect these integration points:

| Integration | Check |
| --- | --- |
| `context_with_system` and session projection | Edited requests still correspond to the active branch's saved entries. |
| `agent_end` / `agent_before_settle` | Below-threshold replies skip branch previews; automatic planning waits for the full assistant run and pending input. |
| `ModelRegistry.runtime` / `ModelRuntime.streamSimple` | Native request capture retains the routed model, options, and provider payload. |
| Editor compaction status slot | Progress appears for manual and automatic planning, and clears on completion or cancellation. |
| `AgentSession.getContextUsage()` | The built-in footer shows `?` after reconstruction, then resumes native usage after the next valid reply. |
| `InteractiveMode.showTreeSelector` | Checkpoints select the original records without changing native branch summaries. |

Check these behaviors with each Pi upgrade. The terminal adapters check for the methods they use; the integration tests check how those methods behave.
