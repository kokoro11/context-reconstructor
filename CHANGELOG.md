# Changelog

## Unreleased

- With the default `noMidRunTrigger: true`, automatic reconstruction now checks the threshold only when you send a message. If a reply crosses the threshold, the check waits for your next message.
- Save each reconstructed conversation as a Pi compaction checkpoint. Requests, previews, and resumed sessions read the same checkpoint.
- Build the edit index from saved messages across all trigger modes. Other extensions can still change outgoing requests without changing the saved reconstruction.
- Earlier edit records remain in session files, but their edits are no longer applied. Run `/reconstruct` again to create a checkpoint in the new format.

## 1.2.1

- Avoid rebuilding conversation history when another extension makes the same message changes across model requests.

## 1.2.0

- Use `ASSISTANT:mid` or `ASSISTANT:end` to protect unfinished or completed assistant text separately.
- Use `TOOL` to protect all tool calls and results, or `THINK` to protect all thinking entries.
- Automatic reconstruction can now edit the latest user message. Add `USER` to `protectedMessages` to protect user messages.
- Manual reconstruction now saves only plans that shrink the context. A plan that keeps everything leaves no separate result card.
- Reconstruction works with extensions that change message contents while keeping the same history structure.
- Removed `--reconstruct-threshold` CLI flag.

## 1.1.1

- Restore reconstruction checkpoints, editor progress, and Escape cancellation on Pi 1.9.

## 1.1.0

- Reuse the active branch's edited history and shared size calculations to reduce repeated work during requests, previews, planning, and retries.
- Skip repeated automatic reconstruction attempts until the saved conversation or selected model changes.
- Preserve valid JSON when numeric truncation shortens tool arguments and the JSON structure fits the requested budget.
- Keep result-card and tree token comparisons fixed to the accepted reconstruction.
- Show unknown context usage in Pi's footer after reconstruction until a later model reply reports a fresh count.

## 1.0.1

- Clarify the package description and README around Edit-Script compaction and prefix-cache reuse.

## 1.0.0

Initial release.

- Reconstruct long Pi conversations with model-planned edits and summaries while retaining the original session transcript.
- Run `/reconstruct` with an optional focus, or configure automatic reconstruction thresholds and protected messages.
- Keep edits on their conversation branch and restore them when resuming a session.
- Reuse conversation prompt caching during planning, with an optional isolated planning mode.
- Inspect history with `/reconstruct-ctx` and review plans, token savings, and cache measurements in expandable cards.
- Queue input during reconstruction, cancel with Escape, and revisit reconstruction checkpoints through Pi's session tree.
