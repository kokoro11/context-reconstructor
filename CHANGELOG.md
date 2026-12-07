# Changelog

## 1.0.0

Initial release.

- Reconstruct long Pi conversations with model-planned edits and summaries while retaining the original session transcript.
- Run `/reconstruct` with an optional focus, or configure automatic reconstruction thresholds and protected messages.
- Keep edits on their conversation branch and restore them when resuming a session.
- Reuse conversation prompt caching during planning, with an optional isolated planning mode.
- Inspect history with `/reconstruct-ctx` and review plans, token savings, and cache measurements in expandable cards.
- Queue input during reconstruction, cancel with Escape, and revisit reconstruction checkpoints through Pi's session tree.
