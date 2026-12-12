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
  → history.ts: index the active messages
  → planner.ts: request an Edit-Script
  → script.ts / plan.ts: validate and resolve edits
  → history.ts / token-size.ts: render and measure the edited messages
  → checkpoint.ts: store the messages in a native compaction entry
  → session-context.ts: restore the messages whenever Pi builds the session view
```

The script format is documented in [Edit-Script](docs/edit-script.md), and user-facing options in [Settings](docs/settings.md). `AGENTS.md` routes changes to their source files and tests.

## Request and storage lifecycle

The entry point cancels Pi's default compaction when the extension can save its own checkpoints. A checkpoint uses a native `compaction` entry whose kept starting point is the entry itself. `details.messages` stores the complete edited message sequence, including system messages in their original positions. `details.labels` preserves generated summary, thinking, and tool-history roles for future plans without adding fields to the messages sent to providers. `details.result` stores the card and its measurements. The native `summary` is empty.

`session-context.ts` registers the session at startup so reopening a session and previewing before the first prompt use the checkpoint. It replaces Pi's generated summary and system checkpoint in the session view with the saved messages and leaves later entries in place. Pi's temporary settlement managers share the session header, so they use the same reader. No edited history copy is retained by the extension between requests. Older sparse edit records are left in the session file; the reader only applies the new checkpoint format.

With `noMidRunTrigger` enabled, `before_agent_start` arms the first request for a new user prompt. The check runs in Pi's `prepareRequest` after prompt and tool messages have been saved, before Pi builds its provider request. It only saves a checkpoint; it does not return replacement request messages. Before checking tokens, the extension compares recent entries to the last automatic attempt. With end-of-run checks enabled, `agent_end` subscribes to `agent_before_settle` only when the threshold is crossed. The one-shot handler returns a compaction draft after Pi drains continuations. It does not request a new turn. `agent_settled` releases unused subscriptions.

`editor-progress.ts` uses Pi's compaction status slot in the editor border when the private UI and status methods are available. It captures the TUI when Pi binds the extension context so the spinner can also run outside streaming. `progress.ts` handles Escape for reconstruction alone and sends a progress widget to RPC clients. Automatic reconstruction uses Pi's normal message queue. The terminal prompt loop already waits for `/reconstruct`; concurrent SDK and RPC prompts wait at `input`, then resume through Pi unchanged. Manual reconstruction guards session and branch changes so pending input stays in its original conversation. Shutdown clears the loader and releases held input without sending it.

`transcript.ts` displays the planning guide, hint, retries, and edit outcomes in expandable cards. The request card shows a message count. Notice entries are skipped when checking whether the history changed during planning, and Pi keeps them out of model requests.

`preview.ts` uses the same planner input builder for `/reconstruct-ctx`. It displays only the index through a terminal notice, without appending entries or sending a model request. `transcript.ts` strips terminal control characters before displaying model-supplied text.

`settings.ts` validates [protected-message selectors](docs/settings.md#protected-messages). Reconstruction and `/reconstruct-ctx` both call `protectHistory` in `history.ts` before building the hint. Assistant selectors that distinguish replies use the source message's `stopReason`; tool selectors match indexed calls and results even if replay sends them as ordinary history. The protected flags are used to display the hint and validate edits for the current plan.

Pi represents several indexed rows in one assistant message. `renderHistory` reuses unchanged messages and blocks and rebuilds only affected messages. `plan.ts` passes affected row positions to `tool-history.ts` so it pairs calls and results only in exchanges touched by a draft. If a pair is split or its signed thinking changes, surviving calls and results can be sent as ordinary history. `history-markup.ts` formats these blocks and escapes literal closing tags. If conversion would reformat a protected or pre-`start` entry, the draft is rejected.

For `THINK` token limits, `history.ts` uses reported reasoning usage when a response has exactly one thinking block. Otherwise it estimates from readable text; opaque payload bytes are provider metadata.

`history.ts` uses the latest valid assistant usage or checkpoint estimate and adds the messages since then. An intervening native edit invalidates the earlier count. `index.ts` measures each rendered draft once, including summary markup and reported hidden reasoning tokens, and saves the counts for the card and tree. Pi's native footer shows unknown usage until a later assistant reply reports a count.

## Planning requests

`settings.ts` reads Pi's merged settings after binding the session. Manual, automatic, and preview commands share the planning input builder. `planner.ts` budgets the complete conversation and formats the final user message. Retries use the same conversation and carry forward only the preceding draft and error. They reuse the rendered hint when it fits and shorten previews under the same row headings when space runs short. Planning usage is recorded separately; Pi's provider retry policy is independent of draft validation.

Request-time planning, after-reply planning, `/reconstruct`, and preview all index the saved branch. Request-only transformations run later and do not change the index or the saved checkpoint. Both reconstruction modes require a reduction in size.

`json-shape.ts` measures tool JSON without generating the serialized body and stops previews at their requested length. The planning budget and hint rows share measured lengths across retries. Numeric truncation of tool arguments uses `json-truncate.ts`: reserve space for the JSON structure, share the remaining escaped UTF-8 bytes among string values, and fall back to a plain byte prefix if the structure does not fit.

With `prefixMode` enabled, `native-request.ts` observes the Pi SDK's final transcript, routed model, and options at `ModelRuntime.streamSimple`, after context handlers and image filtering. The observer is scoped to the session ID and cleared on branch changes and shutdown. Planning compares Pi's previous request view to the current history, bounded by the message count at the time of the call. On a match it reuses the sent prefix and converts only newer messages, with Pi's current image setting applied to the result. This is separate from the checkpoint reader.

`request-context.ts` preserves the session key, cache retention, and provider payload hooks in prefix mode. It asks adapters to avoid updating their continuation state where supported. `cache-boundary.ts` keeps explicit Anthropic, compatible Chat Completions, and Bedrock cache markers on shared history. Adapters with implicit caching, including OpenAI Responses, manage their own boundaries. In isolated mode, `request-context.ts` sets `cacheRetention: "none"` and uses a new session ID. Neither mode runs the agent's tool loop.

## Tree checkpoints

`tree.ts` uses Pi's native compaction layout and substitutes the expandable reconstruction card for the empty summary in the chat. It labels checkpoints in the tree while preserving their IDs, positions, and labels. Pi owns branch selection and summarization.

## Pi upgrades

Development dependencies pin the host packages to the tested Pi version. Published peer dependencies use `*` because Pi supplies those packages when loading extensions.

Before changing the tested version, run the full suite and inspect these integration points:

| Integration | Check |
| --- | --- |
| `AgentSession.bindExtensions`, `agent.prepareRequest`, and `SessionManager.buildSessionProjection` | The first request, tool follow-ups, reopen, and temporary settlement views read the same checkpoint and include later messages. |
| `AgentSession.refreshContext` and entry notifications | A manual or pre-request checkpoint immediately updates Pi's context and shows a result card. |
| `agent_end` / `agent_before_settle` | Below-threshold replies skip branch previews; automatic planning waits for the full assistant run and pending input. |
| `ModelRegistry.runtime` / `ModelRuntime.streamSimple` | Native request capture retains the routed model, options, and provider payload. |
| Editor compaction status slot | Progress appears for manual and automatic planning, and clears on completion or cancellation. |
| Native context usage | The footer shows `?` after reconstruction, then resumes native usage after the next valid reply. |
| `InteractiveMode.showTreeSelector` and `addMessageToChat` | Checkpoints display a result card and can be selected without changing branch summaries. |

Check these behaviors with each Pi upgrade. The terminal adapters check for the methods they use; the integration tests check how those methods behave.
