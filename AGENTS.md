# Repository guide

This Pi extension saves a reconstructed conversation in a native compaction entry. `index.ts` owns the lifecycle; `planner.ts` requests a script; `script.ts`, `plan.ts`, and `history.ts` resolve and render it; `checkpoint.ts` saves and restores the messages in Pi's session view. The original transcript remains append-only.

**Compatibility:** Never gate runtime features on hard-coded Pi or dependency versions, including exact matches, ranges, and allowlists. Use public interfaces where available, detect the capabilities optional integrations need, and verify their behavior with the [Pi upgrade checks](DEV.md#pi-upgrades). Keep exact development pins for reproducible tests.

Source filenames below are relative to `extensions/context-reconstructor/`.

- **Lifecycle, persistence, token accounting, or Pi upgrades:** Read [DEV.md](DEV.md), `index.ts`, `checkpoint.ts`, and `history.ts`; verify with `tests/pi.test.ts`, `tests/reconstruction-modes.test.ts`, `tests/token-size.test.ts`, and `tests/footer.test.ts`.
- **Edit-Script, truncation, or tool-history rendering:** Read [the protocol reference](docs/edit-script.md), `planner.ts`, `script.ts`, `plan.ts`, `json-shape.ts`, `history.ts`, and `history-markup.ts`; verify with `tests/protocol.test.ts`.
- **Planning, request sizing, or prompt caching:** Read [planning requests](DEV.md#planning-requests), `planner.ts`, `json-shape.ts`, `history.ts`, and `request-context.ts`; verify with `tests/token-size.test.ts`, `tests/prefix-mode.test.ts`, and `tests/prefix-wire.test.ts`.
- **Settings or trigger timing:** Read [settings](docs/settings.md), `settings.ts`, `index.ts`, and `tests/settings.test.ts`.
- **Protected messages:** Read [selector settings](docs/settings.md#protected-messages), `settings.ts` for validation, `history.ts` for matching, and `transcript.ts` for terminal preview; verify with `tests/settings.test.ts`.
- **Cards, preview, progress, or cancellation:** Read `transcript.ts` and `progress.ts`; verify with `tests/pi.test.ts` and `tests/progress.test.ts`.
- **Tree navigation:** Read `transcript.ts` and `tests/tree.test.ts`; checkpoint display must preserve native branch selection and summarization.
- **Verification:** Use `tests/fixture.ts` for credential-free Pi sessions and follow [the checks](DEV.md#checks).
- **Documentation or releases:** Keep user guidance in [README.md](README.md), [settings](docs/settings.md), and [the protocol reference](docs/edit-script.md); keep maintenance procedures in [DEV.md](DEV.md); record release changes in [CHANGELOG.md](CHANGELOG.md) and the package version in `package.json`.
