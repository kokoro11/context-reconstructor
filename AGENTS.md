# Repository guide

This Pi extension applies a branch-local edit log to outgoing model requests. `index.ts` owns the lifecycle; `planner.ts` requests a script; `script.ts` and `plan.ts` validate and resolve it; `history.ts` replays saved edits. The session transcript remains append-only.

Source filenames below are relative to `extensions/context-reconstructor/`.

- **Lifecycle, persistence, or Pi upgrades:** Read [DEV.md](DEV.md), `index.ts`, and `history.ts`. Upgrade checks cover private Pi integration points as well as public events.
- **Edit-Script or history rendering:** Read [the protocol reference](docs/edit-script.md), `guidance.ts`, `script.ts`, `plan.ts`, `tool-history.ts`, and `history-markup.ts`; verify with `tests/protocol.test.ts` and `tests/pi.test.ts`.
- **Planning or caching:** Read [planning requests](DEV.md#planning-requests), `planner.ts`, `native-request.ts`, `request-context.ts`, and `cache-boundary.ts`; verify with `tests/prefix-mode.test.ts` and `tests/prefix-wire.test.ts`.
- **Settings or trigger timing:** Read [settings](docs/settings.md), `settings.ts`, and `tests/settings.test.ts`.
- **Cards, preview, progress, or cancellation:** Read `transcript.ts`, `metrics.ts`, `preview.ts`, `progress.ts`, and `editor-progress.ts`; verify with `tests/pi.test.ts` and `tests/progress.test.ts`.
- **Tree navigation:** Read `tree.ts` and `tests/tree.test.ts`; checkpoint display must preserve native branch selection and summarization.
- **Verification:** Use `tests/fixture.ts` for credential-free Pi sessions and follow [the checks](DEV.md#checks).
- **Documentation or releases:** Keep user guidance in [README.md](README.md) and `docs/settings.md` / `docs/edit-script.md`; keep maintenance procedures in [DEV.md](DEV.md) and [releasing](docs/releasing.md). The release guide covers package contents and registry checks.
