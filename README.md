# context-reconstructor

Keep the useful parts of a long Pi conversation. Context Reconstructor asks the model for a small Edit-Script and applies it to the context sent on the next request. Your full transcript stays in the session, and edits follow the branch on which they were made.

## Use it

Requires Pi 1.8 and a model that supports tool calls. From this directory:

```sh
pi -e .
```

Run `/reconstruct` to edit the current context or `/reconstruct keep the test failures and open decisions` to give the model a focus. Use `pi install -l .` to enable the extension for the project.

Run `/reconstruct-ctx` in Pi's terminal to preview the current branch's compaction hint as dim text in the conversation. Pi does not save the preview to the session or send it to the model.

Progress and results appear as `[reconstruct]` cards in the Pi conversation. Results show edit and summary counts, the estimated token change, and the compression percentage. Use Pi's expand key (`Ctrl+O` by default) to see a planning request, an edit plan, or a rejected reply with its tool arguments. The model gets up to three attempts to produce a valid script. Connection failures follow Pi's retry settings. Edits take effect on your next model request.

While the extension is loaded, use `/reconstruct` in place of `/compact`. If a provider rejects an over-limit request, reconstruct and retry the prompt.

## Configure it

Add a `context-reconstructor` object to your Pi `settings.json` or the project's `.pi/settings.json`. Run `/reload` after editing it.

```json
{
  "context-reconstructor": {
    "trigger": { "type": "context-threshold", "value": 80 },
    "noMidRunTrigger": true,
    "summaryGuide": "Record open decisions and the next concrete step.",
    "protectedMessages": ["USER", "ASSISTANT", "SUMMARY", "TOOL:read"],
    "toolMode": true
  }
}
```

The trigger sets the context size above which reconstruction is requested:

| `trigger.type` | `trigger.value` |
| --- | --- |
| `default` | Omit. Follow Pi's `compaction.enabled` and `reserveTokens`. Protect a recent suffix using `keepRecentTokens`. Model overrides apply to both token settings. |
| `context-threshold` | Percentage of the model's context window, such as `80` for 80%. |
| `context-tokens` | Context size in tokens, such as `80000`. |
| `reserve-tokens` | Tokens to leave free, such as `16000`. |
| `never` | Omit. Disable automatic runs and reminders. `/reconstruct` still works. |

`default` is used if you omit `trigger`. The CLI flag `--reconstruct-threshold 80000` overrides the threshold unless the trigger is `never`.

`noMidRunTrigger` defaults to `true` for every trigger. Automatic reconstruction checks before the first model request for a newly submitted user prompt and after the assistant finishes the full run. In tool mode, reminders are delivered on new user requests. Set this option to `false` to check before every model request, including between tool calls and their follow-up requests. `/reconstruct` and direct model calls to `reconstruct` are unchanged.

`summaryGuide` replaces the built-in summary instructions. Omit it for the built-in guide or use `""` to remove that section.

`protectedMessages` marks matching history as `[protected]` in manual, automatic, and tool-driven reconstruction. Use `USER` for user messages, `ASSISTANT` for assistant text, `SUMMARY` for summaries, and `TOOL:<name>` for both calls and results of an exact tool name. The default list is empty; Pi's system entries remain protected.

With `toolMode: true`, Pi offers the `reconstruct` tool with its instructions in the system prompt. At the threshold, the model receives a compaction hint and can apply an Edit-Script before continuing its task. It can also request an index to reconstruct on its own. With `toolMode: false` (the default), the automatic trigger uses a separate planning request.

In either mode, `/reconstruct` plans and applies edits while Pi is idle without starting an assistant turn. Independent planning uses Pi's thinking level and budgets, transport, timeouts, and retry settings. It uses a separate request session with prompt caching disabled. In tool mode the manual plan still receives the conversation's system and tools; the chat card shows the appended hint.

## How edits work

For each reconstruction, the model sees roles, estimated token counts, and previews of up to 128 UTF-8 bytes per entry. Each preview uses the quote style that needs the fewest escapes. Protected entries still show previews, except `SYSTEM`. Index numbers are temporary and may change after reconstruction. The model submits instructions like these:

```text
start #3
truncate #3~4 1000
truncate #5 "Verified the new cache key."
drop #6
keep #7~8
summary>
The next step is to test the resumed session.
```

On providers that support freeform tools, the model sends the script as raw text. Pi uses one text field on other providers.

- `start` preserves every earlier entry exactly, giving the provider a stable prefix for prompt caching.
- `keep` retains the original entry, and `drop` removes the selected entries.
- `drop_all_think n` removes unprotected `THINK` blocks above `n` tokens from the `start` index onward. Use a nonnegative integer. Only the last valid line takes effect. `keep` and quoted summary replacements take precedence.
- `truncate` requires a nonnegative integer or quoted text. A number sets the UTF-8 byte limit for each entry, excluding the truncation marker. Text in single quotes, double quotes, or backticks replaces one entry or replaces a range's editable entries with one summary at the first editable slot. Write `\n` for a newline and use a backslash to escape the matching quote within the text.
- `THINK` entries stay whole. Numeric `truncate` drops a `THINK` entry when its indexed token count exceeds the specified limit, including within a range. Quoted `truncate` replaces even a single `THINK` entry with a `SUMMARY`. An opaque `THINK` entry shows a preview only if the provider supplies readable text.
- `summary>` appends a multiline summary. Previous summaries appear in the next index and can be edited again.
- `<<<fail_current_reconstruct>>>` anywhere in the script, including in a replacement or summary, rejects the entire draft and asks for a fresh plan with the history index.

Reconstruction summaries are sent as `user` messages wrapped in `<context_summary_message role="summary">` and `</context_summary_message>`.

You can drop a call, its result, or linked signed thinking separately. The surviving calls and results keep their content and are sent as ordinary history. If that would change an entry before `start`, the draft is rejected and the model is asked to move `start` earlier or keep the exchange intact.

Unlisted entries stay intact unless `drop_all_think` applies. Ranges skip protected entries and edit the rest. Edits aimed solely at protected entries, overlapping ranges, and malformed instructions reject the entire draft and request a correction. Skipped edits report the line, target, and reason. The automatic isolated planner also protects the latest user message and applies only edits that reduce the estimated context size.
