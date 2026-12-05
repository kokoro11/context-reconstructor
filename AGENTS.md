# Repository guide

This Pi extension projects a branch-local edit log onto model requests; the session transcript remains append-only.

- **Pi lifecycle or persistence:** Read [DEV.md](DEV.md) and `extensions/context-reconstructor/index.ts`. `history.ts` connects persisted entries to indexed rows and provider messages.
- **Edit-Script behavior:** Read `script.ts` and `plan.ts` under `extensions/context-reconstructor/`, plus `tests/protocol.test.ts`. The neighboring `planner.ts` owns the model-facing hint and tool schema.
- **End-to-end changes:** Add Pi request and branch cases in `tests/pi.test.ts` using the scripted provider. Run the checks in [DEV.md](DEV.md).
