# context-reconstructor

Keep the useful parts of a long Pi conversation. Context Reconstructor asks the model for a small Edit-Script and applies it to the context sent on the next request. Your full transcript stays in the session, and edits follow the branch on which they were made.

## Use it

Requires Pi 1.8. From this directory:

```sh
pi -e .
```

Run `/reconstruct` to edit the current context or `/reconstruct keep the test failures and open decisions` to give the model a focus. Use `pi install -l .` to enable the extension for the project.

Run `/reconstruct-ctx` in Pi's terminal to show just the current branch's indexed history as dim text in the conversation. Pi does not save the preview to the session or send it to the model.

While Pi shows **Reconstructing context…**, you can keep typing and submit messages. Pi processes them after reconstruction. Press `Esc` to cancel the reconstruction and continue with the existing context. To switch sessions or branches during `/reconstruct`, cancel it first.

Planning details and results appear as `[reconstruct]` cards in the Pi conversation. Results show edit and summary counts, the estimated token change, and the compression percentage. Use Pi's expand key (`Ctrl+O` by default) to see the planning guide and hint, an edit plan, or a rejected reply. Planning cards also show how many messages were reused from the conversation. The model gets up to three attempts to produce a valid script. Connection failures follow Pi's retry settings. Edits take effect on your next model request.

`CH` compares the cache tokens read by the accepted planning request with the context token count Pi displayed before reconstruction. A retry can exceed 100% if the provider also cached part of the planning message. The card omits `CH` when Pi has no context count.

In Pi 1.8.0, `/tree` shows a `[reconstruct]` checkpoint with the estimated token counts before and after each successful reconstruction. Select the checkpoint to continue with those edits, or select an earlier point to continue with the history as it was then. On other Pi versions, look for `[custom: context-reconstructor]` in the tree's **All** filter.

While the extension is loaded, use `/reconstruct` in place of `/compact`. Set the trigger early enough to leave room for the planning guide, index, and reply. If they do not fit alongside the conversation, reconstruction stops without applying edits.

## Configure it

Add a `context-reconstructor` object to your Pi `settings.json` or the project's `.pi/settings.json`. Run `/reload` after editing it.

```json
{
  "context-reconstructor": {
    "trigger": { "type": "context-threshold", "value": 80 },
    "noMidRunTrigger": true,
    "prefixMode": true,
    "summaryGuide": "Record open decisions and the next concrete step.",
    "protectedMessages": ["USER", "ASSISTANT", "SUMMARY", "TOOL:read"]
  }
}
```

The trigger sets the context size above which reconstruction is requested:

| `trigger.type` | `trigger.value` |
| --- | --- |
| `default` | Omit. Follow Pi's `compaction.enabled` and `reserveTokens`, including model overrides. |
| `context-threshold` | Percentage of the model's context window, such as `80` for 80%. |
| `context-tokens` | Context size in tokens, such as `80000`. |
| `reserve-tokens` | Tokens to leave free, such as `16000`. |
| `never` | Omit. Disable automatic reconstruction. `/reconstruct` still works. |

`default` is used if you omit `trigger`. The CLI flag `--reconstruct-threshold 80000` overrides the threshold unless the trigger is `never`.

`noMidRunTrigger` defaults to `true` for every trigger. Automatic reconstruction checks before the first model request for a newly submitted user prompt and after the assistant finishes the full run. Set this option to `false` to check before every model request, including between tool calls and their follow-up requests.

`prefixMode` defaults to `true`. Manual and automatic planning extend Pi's native request with one final user message containing the reconstruction guide and edit index. This keeps the system instructions, tool definitions, and conversation in place and reuses the conversation's cache settings. Reconstruction never executes tools. Set `prefixMode` to `false` to use a separate request with a reconstruction-specific system prompt, no tool definitions, and caching disabled.

`summaryGuide` replaces the built-in summary instructions. Omit it for the built-in guide or use `""` to remove that section.

`protectedMessages` marks matching history as `[protected]`. Use `USER` for user messages, `ASSISTANT` for assistant text, `SUMMARY` for summaries, and `TOOL:<name>` for both calls and results of an exact tool name. The default list is empty; Pi's system entries remain protected.

Planning follows Pi's model settings, transport, timeouts, and retry settings. `/reconstruct` works while Pi is idle without starting an assistant turn. Cache reuse depends on the provider, the age and length of the shared prefix, and changes to the model, tools, or conversation.

## How edits work

Past tool calls and results remain in the planning conversation in both modes. On a retry, the final message also contains the previous script, when available, and the error.

The edit index shows roles, estimated token counts, `[n images]` for entries with images, and previews of up to 128 UTF-8 bytes per entry. The protected `#0 SYSTEM` row is omitted; other entries keep their indices. Index numbers are temporary and may change after reconstruction. The model submits instructions like these:

```text
#3 start
drop_all_think 1000
#3~4 truncate 1000
#5 truncate :Verified the new cache key.
#6 drop
#7~8 keep
summary>
The next step is to test the resumed session.
```

The model replies with the Edit-Script as plain text. The extension validates it before applying any edits.

- `#N start` preserves every earlier entry exactly, giving the provider a stable prefix for prompt caching.
- `keep` retains the original entry, and `drop` removes the selected entries.
- `drop_all_think n` is optional and may appear once, immediately after `start`. It removes unprotected `THINK` blocks above `n` tokens from the start index onward. Use a nonnegative integer. `keep` and text replacements take precedence.
- `truncate` takes a nonnegative integer, `:text`, or text in matching single quotes, double quotes, or backticks. A number sets the UTF-8 byte limit per entry, excluding the truncation marker. `:text` runs to the end of the line and takes quotes and backslashes literally. Quoted strings accept escapes such as `\n` for a newline. Text replaces a single entry in place. For `#N~M truncate` with text, the editable entries are dropped and one summary is inserted after `#M`, even if `#M` is protected or dropped. Both numeric and text truncation remove all images from the edited entries in the model's context.
- Numeric `truncate` drops a `THINK` entry when its indexed token count exceeds the specified limit. A text replacement for a single `THINK` entry stays in the assistant message as `<context_message role="think">` history. An opaque `THINK` entry shows a preview only if the provider supplies readable text.
- `summary>` appends a multiline summary. Previous summaries appear in the next index and can be edited again.
- `<<<fail_current_reconstruct>>>` anywhere in the script, including in a replacement or summary, rejects the entire draft and asks for a fresh plan with the history index.

Reconstruction summaries are sent as `user` messages wrapped in `<context_message role="summary">` and `</context_message>`.

You can drop a call, its result, or linked signed thinking separately. Calls and results that need to leave a native tool exchange keep their content in `<context_message>` blocks with `role="toolcall"` or `role="toolresult"` and a `tool="name"` attribute. The draft is rejected if that would reformat a protected entry or an entry before `start`.

Unlisted entries stay intact unless `drop_all_think` applies. Use `#N op` or `#N~M op` for indexed edits, in ascending order without overlap. Ranges skip protected entries and edit the rest. Edits aimed solely at protected entries and malformed instructions reject the entire draft. Skipped edits report the line, target, and reason. Automatic reconstruction also protects the latest user message and applies only edits that reduce the estimated context size.
