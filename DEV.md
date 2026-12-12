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
| Requests, retries, persistence, branch restore, cards, and preview | `tests/pi.test.ts`, `tests/reconstruction-modes.test.ts` |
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
Pi's current session view
  → history.ts: index the active messages and mark protected rows
  → planner.ts: request an Edit-Script
  → script.ts / plan.ts: validate and resolve edits
  → history.ts: render and measure the edited messages
  → checkpoint.ts: save the native compaction entry and restore it in Pi's session view
```

The script format is documented in [Edit-Script](docs/edit-script.md), and user-facing options in [Settings](docs/settings.md). `AGENTS.md` routes changes to their source files and tests.

## Request and storage lifecycle

The entry point cancels Pi's default compaction when the extension can save its own checkpoints. A checkpoint uses a native `compaction` entry whose kept starting point is the entry itself. `details.messages` stores the complete edited message sequence, including system messages in their original positions. `details.labels` preserves generated summary, thinking, and tool-history roles for future plans without adding fields to the messages sent to providers. `details.result` stores the card and its measurements. The native `summary` is empty.

`checkpoint.ts` registers the session at startup so reopening a session and previewing before the first prompt use the checkpoint. It replaces Pi's generated summary and system checkpoint in the session view with the saved messages and leaves later entries in place. Pi's temporary managers share the session header, so they use the same reader. Older sparse edit records are left in the session file; the reader only applies the new checkpoint format.

`index.ts` runs automatic checks in `prepareRequest`, after Pi saves the input and before it builds the provider request. With `noMidRunTrigger` enabled, only a user prompt arms the check in `before_agent_start`. The first request consumes that flag even below threshold. With the setting disabled, every request is eligible. Both paths skip unchanged history on the same model and save accepted edits through the same checkpoint writer as `/reconstruct`.

`progress.ts` captures the TUI when Pi binds the extension context. It uses Pi's editor status slot when available, handles Escape for reconstruction alone and sends a widget to RPC clients. Automatic reconstruction uses Pi's normal message queue. The terminal prompt loop already waits for `/reconstruct`; concurrent SDK and RPC prompts wait at `input`, then resume through Pi unchanged. Manual reconstruction guards session and branch changes so pending input stays in its original conversation. Shutdown clears the loader and releases held input without sending it.

`transcript.ts` displays the planning guide, hint, retries, and edit outcomes in expandable cards. The request card shows a message count. Notice entries are skipped when checking whether the history changed during planning, and Pi keeps them out of model requests.

`/reconstruct-ctx` uses the same planner input builder. `transcript.ts` displays only the index through a terminal notice, without appending entries or sending a model request. It strips terminal control characters before displaying model-supplied text.

`settings.ts` validates [protected-message selectors](docs/settings.md#protected-messages). Reconstruction and `/reconstruct-ctx` use `indexHistory` to apply them. Assistant selectors use the source message's `stopReason`; tool selectors also match calls and results replayed as ordinary history.

Edits use numeric positions in the current index. A missing position keeps the row, `null` drops it, and a string replaces its text. The edit map is not saved. `renderHistory` reuses unchanged messages and blocks. `plan.ts` checks only affected tool exchanges. When a pair is split or signed thinking changes, surviving calls and results can be sent as ordinary history. `history-markup.ts` tracks their roles, formats these blocks and escapes literal closing tags. If conversion would reformat a protected or pre-`start` entry, the draft is rejected.

For `THINK` token limits, `history.ts` uses reported reasoning usage when a response has exactly one thinking block. Otherwise it estimates from readable text; opaque payload bytes are provider metadata.

`history.ts` uses the latest valid assistant usage or checkpoint estimate and adds the messages since then. An intervening native edit invalidates the earlier count. `evaluatePlan` in `plan.ts` measures the rendered draft, including summary markup and reported hidden reasoning tokens. Only a smaller draft becomes a checkpoint with counts for the card and tree. Pi's native footer shows unknown usage until a later assistant reply reports a count.

## Planning requests

`settings.ts` reads Pi's merged settings after binding the session. Manual, automatic, and preview commands share the planning input builder. `planner.ts` budgets the complete conversation and formats the final user message. Retries use the same conversation and carry forward only the preceding draft and error. They reuse the rendered hint when it fits and shorten previews under the same row headings when space runs short. Planning usage is recorded separately; Pi's provider retry policy is independent of draft validation.

Automatic planning, `/reconstruct`, and preview all index the saved branch. Request-only transformations run later and do not change the index or the saved checkpoint.

`json-shape.ts` measures tool JSON without generating the serialized body and stops previews at their requested length. The planning budget and hint rows share measured lengths across retries. Numeric truncation reserves space for the JSON structure, shares the remaining escaped UTF-8 bytes among string values, and falls back to a plain byte prefix if the structure does not fit.

With `prefixMode` enabled, `request-context.ts` observes the Pi SDK's final transcript, routed model, and options at `ModelRuntime.streamSimple`, after context handlers and image filtering. The observer is scoped to the session ID and cleared on branch changes and shutdown. Planning compares Pi's previous request view to the current history, bounded by the message count at the time of the call. On a match it reuses the sent prefix and converts only newer messages, with Pi's current image setting applied to the result.

Prefix mode preserves the session key, cache retention and provider payload hooks. It asks adapters to avoid updating their continuation state where supported and keeps explicit Anthropic, compatible Chat Completions and Bedrock cache markers on shared history. Adapters with implicit caching, including OpenAI Responses, manage their own boundaries. Isolated mode sets `cacheRetention: "none"` and uses a new session ID. Neither mode runs the agent's tool loop.

## Tree checkpoints

`transcript.ts` uses Pi's native compaction layout and substitutes the expandable reconstruction card for the empty summary in the chat. It labels checkpoints in the tree while preserving their IDs, positions, and labels. Pi owns branch selection and summarization.

## Pi upgrades

Development dependencies pin the host packages to the tested Pi version. Published peer dependencies use `*` because Pi supplies those packages when loading extensions.

Before changing the tested version, run the full suite and inspect these integration points:

| Integration | Check |
| --- | --- |
| `AgentSession.bindExtensions`, `agent.prepareRequest`, and `SessionManager.buildSessionProjection` | The first request, tool follow-ups, reopen, and temporary settlement views read the same checkpoint and include later messages. |
| `AgentSession.refreshContext` and entry notifications | A manual or pre-request checkpoint immediately updates Pi's context and shows a result card. |
| `before_agent_start` / `agent.prepareRequest` | By default, an oversized reply, tool follow-up or extension-initiated turn waits for the next user prompt. With `noMidRunTrigger: false`, tool follow-ups can trigger planning. |
| `ModelRegistry.runtime` / `ModelRuntime.streamSimple` | Native request capture retains the routed model, options, and provider payload. |
| Editor compaction status slot | Progress appears for manual and automatic planning, and clears on completion or cancellation. |
| Native context usage | The footer shows `?` after reconstruction, then resumes native usage after the next valid reply. |
| `InteractiveMode.showTreeSelector` and `addMessageToChat` | Checkpoints display a result card and can be selected without changing branch summaries. |

Check these behaviors with each Pi upgrade. The terminal adapters check for the methods they use; the integration tests check how those methods behave.
