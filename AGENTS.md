# Repository guide

This Pi extension applies a branch-local edit log to outgoing model requests. `index.ts` owns the lifecycle; `planner.ts` requests a script; `script.ts` and `plan.ts` validate and resolve it; `history.ts` replays saved edits; `edited-history.ts` retains the rendered active branch. The session transcript remains append-only.

**Compatibility:** Never gate runtime features on hard-coded Pi or dependency versions, including exact matches, ranges, and allowlists. Use public interfaces where available, detect the capabilities optional integrations need, and verify their behavior with the [Pi upgrade checks](DEV.md#pi-upgrades). Keep exact development pins for reproducible tests.

Source filenames below are relative to `extensions/context-reconstructor/`.

- **Lifecycle, persistence, token accounting, or Pi upgrades:** Read [DEV.md](DEV.md), `index.ts`, `history.ts`, `edited-history.ts`, `token-size.ts`, and `footer-context.ts`; verify with `tests/pi.test.ts`, `tests/edited-history.test.ts`, `tests/token-size.test.ts`, and `tests/footer.test.ts`. Upgrade checks cover private Pi integration points as well as public events.
- **Edit-Script, truncation, or tool-history rendering:** Read [the protocol reference](docs/edit-script.md), `guidance.ts`, `script.ts`, `plan.ts`, `json-truncate.ts`, `tool-history.ts`, and `history-markup.ts`; verify with `tests/protocol.test.ts`.
- **Planning, request sizing, or prompt caching:** Read [planning requests](DEV.md#planning-requests), `planner.ts`, `json-shape.ts`, `native-request.ts`, `request-context.ts`, `prefix.ts`, and `cache-boundary.ts`; verify with `tests/token-size.test.ts`, `tests/prefix-mode.test.ts`, and `tests/prefix-wire.test.ts`.
- **Settings or trigger timing:** Read [settings](docs/settings.md), `settings.ts`, and `tests/settings.test.ts`.
- **Protected messages:** Read [selector settings](docs/settings.md#protected-messages), `settings.ts` for validation, `history.ts` for matching, and `preview.ts` for terminal preview; verify with `tests/settings.test.ts`.
- **Cards, preview, progress, or cancellation:** Read `transcript.ts`, `preview.ts`, `progress.ts`, and `editor-progress.ts`; verify with `tests/pi.test.ts` and `tests/progress.test.ts`.
- **Tree navigation:** Read `tree.ts` and `tests/tree.test.ts`; checkpoint display must preserve native branch selection and summarization.
- **Verification:** Use `tests/fixture.ts` for credential-free Pi sessions and follow [the checks](DEV.md#checks).
- **Documentation or releases:** Keep user guidance in [README.md](README.md), [settings](docs/settings.md), and [the protocol reference](docs/edit-script.md); keep maintenance procedures in [DEV.md](DEV.md); record release changes in [CHANGELOG.md](CHANGELOG.md) and the package version in `package.json`.
