# Repository guide

This Pi extension projects a branch-local edit log onto model requests; the session transcript remains append-only.

- **Pi lifecycle or persistence:** Read [DEV.md](DEV.md) and `extensions/context-reconstructor/index.ts`. `history.ts` connects persisted entries to indexed rows and provider messages.
- **Edit-Script behavior:** Read `script.ts` and `plan.ts` under `extensions/context-reconstructor/`, plus `tests/protocol.test.ts`. `guidance.ts` serves both model entry points; `planner.ts` runs the isolated planning request.
- **Settings or model-driven edits:** Read `settings.ts`, `tool-mode.ts`, and `tests/settings.test.ts`.
- **End-to-end changes:** Use the scripted provider in `tests/fixture.ts` for Pi request and branch cases. Run the checks in [DEV.md](DEV.md).
