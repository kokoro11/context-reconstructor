# Edit-Script reference

[README](../README.md) · [Settings](settings.md)

The planning model returns an Edit-Script as plain text. The extension validates it, saves the resolved edits on the active branch, and applies them to future requests. You can inspect the script by expanding its `[reconstruct]` result card.

## History index

The model receives the conversation and an index of editable history. Each row shows its role, estimated token count or `[protected]` status, image count when present, and a short text preview. Use [`protectedMessages`](settings.md#protected-messages) to choose which entries to protect.

Previews use up to 128 UTF-8 bytes of source text per entry and shrink when the planning request has less room. The protected `#0 SYSTEM` row is omitted from the displayed index; other entries retain their numbers. These numbers are temporary and may change after reconstruction, so summaries should identify information by its content.

Thinking entries can be opaque. They show a preview only when the provider supplies readable text.

When applying edits to a request, the extension matches history by message count and ordered message types, including the block types within assistant messages. Content changes from other extensions are kept for entries that the edit plan leaves alone. If the count or types differ, reconstruction reports an error and leaves that request as it was, without asking for another plan.

## Example

For a history containing the selected entries:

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

## Instructions

| Instruction | Effect |
| --- | --- |
| `#N start` | Required first line. Preserve every earlier entry exactly. |
| `drop_all_think n` | Remove unprotected thinking entries above `n` tokens from the start index onward. Optional; allowed once, on the line immediately after `start`. |
| `#N keep` | Retain the selected entry in full. |
| `#N drop` | Remove the selected entry from future model requests. |
| `#N truncate n` | Shorten each selected entry to a budget of `n` UTF-8 bytes. Thinking entries use a token limit instead; see below. |
| `#N truncate :text` | Replace one entry's content with the text after the colon. |
| `#N~M truncate :text` | Drop editable entries in the range and insert one summary after `#M`, even when `#M` is protected or dropped. |
| `summary>` | Append a multiline summary containing every following line. |
| `<<<fail_current_reconstruct>>>` | Reject the entire draft and request another plan. |

Use `#N op` for one entry or `#N~M op` for an inclusive range. List indexed edits in ascending order without overlap. Unlisted entries remain intact unless `drop_all_think` applies.

### Truncation and replacement

Numeric limits are nonnegative integers. For tool arguments, the extension keeps valid JSON by shortening string values without removing keys or array elements. A shortened value ends with `…` when the marker fits within the byte limit.

If the JSON structure alone exceeds `n`, or the entry is ordinary text, the extension keeps whole UTF-8 characters from the start and adds `...[TRUNCATED]` outside the limit. Both numeric and text truncation remove all images from the entries they edit.

Text replacements accept `:text` or matching single quotes, double quotes, or backticks:

```text
#3 start
#3 truncate :Quotes "and" backslashes \ stay literal here.
#4 truncate "First line\nSecond line"
```

The colon form runs through the end of the line and preserves spaces, quotes, and backslashes literally. Quoted forms accept JSON escapes such as `\n`, plus an escape for their matching delimiter.

### Thinking

Numeric `truncate` drops a `THINK` entry when its indexed token count exceeds the limit; smaller entries stay intact. With `drop_all_think` present, the lower of the two limits applies. Explicit `keep` and text replacements take precedence over bulk thinking removal.

A text replacement for a single `THINK` entry stays within its assistant message as `<context_message role="think">` history.

### Summaries

Range summaries appear after the last selected row. `summary>` adds a tail summary without removing any original entries by itself. Previous summaries appear in later indices and can be edited again.

Reconstruction summaries are sent as `user` messages wrapped in `<context_message role="summary">` and `</context_message>`.

### Tool history

A tool call, its result, and linked signed thinking can be dropped separately. When edits break a native tool exchange, surviving calls or results retain their content in `<context_message>` blocks with `role="toolcall"` or `role="toolresult"` and a `tool="name"` attribute.

A draft is rejected if that conversion would reformat a protected entry or an entry before `start`.

## Validation and retries

- Exactly one `start` line is required.
- Malformed instructions, overlapping or out-of-order ranges, and drops or truncations aimed entirely at protected entries reject the draft.
- Ranges containing both protected and editable entries leave protected entries intact.
- Targets outside the index or before `start` are skipped. A partially applied plan reports each skipped line, target, and reason.
- The rejection marker rejects the whole draft even when it appears inside replacement text or a summary.
- Both automatic and manual reconstruction require a reduction in estimated context size.

The model gets up to three attempts to produce an acceptable plan. A retry uses the same conversation and adds the preceding script, when available, and its error to the final planning message. Connection failures follow Pi's separate retry settings.

Cancellation, failure, and a plan that keeps everything leave the existing context unchanged. A plan that keeps everything has no separate result card.

## Results and cache measurements

The result card compares the session's token count before reconstruction with an estimate of the edited conversation. The estimate includes summary markup and reported hidden reasoning tokens where available. The card and tree use the saved counts, so later messages do not change them.

`CH` divides the cache tokens read by the accepted planning request by the context token count before reconstruction. A retry can exceed 100% when the provider also cached part of the planning message. The card omits the token change and `CH` when no starting count is available.

Planning cards show how many conversation messages were included without storing a second copy of their contents.
