# context-reconstructor

An [Edit-Script](docs/edit-script.md)-based context compaction mechanism for [Pi](https://github.com/earendil-works/pi) that can [reuse prefix cache](docs/settings.md#planning-and-prompt-caching) during compaction.

Context Reconstructor asks your current model what to keep, shorten, drop, or summarize, then applies those edits to future model requests. Edits stay with their conversation branch and survive session restarts.

Requires Pi 1.8 or later.

## Usage

In an existing Pi conversation, run:

```text
/reconstruct
```

Or tell the model what matters:

```text
/reconstruct keep the test failures and open decisions
```

Run this while Pi is idle. The model returns an Edit-Script, which the extension checks before saving. A `[reconstruct]` card shows the result; edits take effect on the next model request.

To preview the current branch's edit index in Pi's terminal:

```text
/reconstruct-ctx
```

The preview makes no model request and is neither saved to the session nor sent to the model.

## Install

Install from npm:

```sh
pi install npm:context-reconstructor
```

Add `-l` to install only for the current project. Restart Pi or run `/reload` to load it.

Or install from GitHub:

```sh
pi install git:github.com/kokoro11/context-reconstructor
```

From a local checkout, use `pi -e .` to try it for one run, or `pi install -l .` to enable it for the project.

## During reconstruction

While Pi shows **Reconstructing context…**, you can keep typing and submit messages. Pi processes them afterwards. Press `Esc` to cancel and continue with the existing context. Finish or cancel a manual reconstruction before switching sessions or branches.

Result cards show edit and summary counts, estimated token savings, and the compression percentage. Expand a card with `Ctrl+O` (Pi's default) to inspect the planning instructions, edit plan, or rejected reply. The [Edit-Script reference](docs/edit-script.md) explains the edits, validation rules, and `CH` cache measurement.

After reconstruction, the built-in footer shows `?` for context usage until a model reply reports the new count.

`/tree` shows a `[reconstruct]` checkpoint with estimated token counts before and after each successful reconstruction. Select it to continue with those edits, or select an earlier point to resume from that history.

## Configuration

Automatic reconstruction follows Pi's compaction threshold by default. Checks happen before a new user prompt's first model request and after the assistant finishes its full run.

To choose a custom threshold and protect user/assistant messages from compaction, you can add this to your Pi `settings.json` or the project's `.pi/settings.json`:

```json
{
  "context-reconstructor": {
    "trigger": { "type": "context-tokens", "value": 250000 },
    "protectedMessages": ["USER", "ASSISTANT:end"]
  }
}
```

See [Settings](docs/settings.md) for the full configuration guide.

## Limits and safety

- While loaded, the extension replaces Pi's built-in compaction. Use `/reconstruct` in place of `/compact`.
- Leave room for the planning guide, edit index, and reply. If they do not fit alongside the conversation, reconstruction stops without applying edits.
- Planning makes additional requests to the selected model and uses its tokens. It never executes tools.
- The model chooses what information to retain. Use a focus and protected messages for information you need preserved.
- Estimated token counts can differ from the model's reported usage.
- Dropped content remains in the saved transcript. Reconstruction does not erase sensitive information from session files.
- Each checkpoint adds its reconstructed messages to the session file. Model context shrinks while the file grows.
- Keep the extension enabled when resuming a reconstructed session. To continue without it, select an earlier point in `/tree`.

## Contributing

Report problems on [GitHub Issues](https://github.com/kokoro11/context-reconstructor/issues). For local checks and architecture, read the [development guide](https://github.com/kokoro11/context-reconstructor/blob/master/DEV.md). Release changes are in the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE)
