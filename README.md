# context-reconstructor

Keep the useful parts of a long Pi conversation. Context Reconstructor asks the model for a small Edit-Script and applies it to the context sent on the next request. Your full transcript stays in the session, and edits follow the branch on which they were made.

## Use it

Requires Pi 1.8 and a model that supports tool calls. From this directory:

```sh
pi -e .
```

Run `/reconstruct` to edit the current context or `/reconstruct keep the test failures and open decisions` to give the model a focus. Use `pi install -l .` to enable the extension for the project.

Progress and results appear as `[reconstruct]` cards in the Pi conversation. Use Pi's expand key (`Ctrl+O` by default) to see each request's system instructions, user message, and tool schema, or to read the edit plan on the result card. Edits take effect on your next model request.

Automatic reconstruction runs before a model request when the estimated context size exceeds the model's window minus Pi's `compaction.reserveTokens`. The estimate uses recent provider usage when available. Per-model reserve settings apply. Set `compaction.enabled` to `false` for manual use, or pass `--reconstruct-threshold 80000` to set an explicit automatic threshold in tokens.

While the extension is loaded, use `/reconstruct` in place of `/compact`. If a provider rejects an over-limit request, reconstruct and retry the prompt.

## How edits work

For each reconstruction, the model sees roles, estimated token counts, and previews of up to 128 UTF-8 bytes per entry. Index numbers are temporary and may change after reconstruction. A dedicated `reconstruct` call returns instructions like these:

```text
start #3
truncate #3~4 1000
truncate #5 "Verified the new cache key."
drop #6
keep #7~8
summary>
The next step is to test the resumed session.
```

- `start` preserves every earlier entry exactly, giving the provider a stable prefix for prompt caching.
- `keep` retains the original entry. `truncate` retains the first 128 UTF-8 bytes of each non-`THINK` entry by default. Append a nonnegative integer to set the byte limit per entry. The truncation marker is separate from that limit. Quoted text replaces one entry or turns a whole range into one summary. `drop` removes the selected entries.
- `THINK` entries stay whole. Bare or numeric `truncate` drops a `THINK` entry when its indexed token count exceeds the limit (128 by default), including within a range. Quoted `truncate` replaces even a single `THINK` entry with a `SUMMARY`. An opaque `THINK` entry shows a preview only if the provider supplies readable text.
- `drop_all_think` removes unprotected `THINK` entries above 128 tokens. Use `drop_all_think 256` to set a different per-entry limit. Only the last valid `drop_all_think` line takes effect. Explicit summary replacements survive. Set `start` at or before the first entry targeted for bulk removal.
- `summary>` appends a multiline summary. Previous summaries appear in the next index and can be edited again.
- `<<<fail_current_reconstruct>>>` anywhere in the script, including in a replacement or summary, rejects the entire draft. The model gets one fresh attempt with the history index. If it rejects the new draft, the context stays as it was.

If the model omits a valid `start` line, the extension asks for a corrected plan once. Protected entries, unmentioned entries, and invalid edits stay intact. Tool edits that would leave an invalid call/result exchange also stay intact. Automatic reconstruction protects the latest user message and applies only edits that reduce the estimated context size.
