# Repository guide

This Pi extension projects a branch-local edit log onto model requests; the session transcript remains append-only.

- **Pi lifecycle or persistence:** Read [DEV.md](DEV.md) and `extensions/context-reconstructor/index.ts`. `history.ts` connects persisted entries to indexed rows and provider messages.
- **Tree checkpoints:** Read `tree.ts` under `extensions/context-reconstructor/` and `tests/tree.test.ts`.
- **Edit-Script behavior:** Read `script.ts`, `plan.ts`, and `guidance.ts` under `extensions/context-reconstructor/`, plus `tests/protocol.test.ts`. `planner.ts` requests and reads the model's text reply.
- **Planning requests or prompt caching:** Read the planning section of [DEV.md](DEV.md), `native-request.ts`, `request-context.ts`, and `cache-boundary.ts`. `tests/prefix-wire.test.ts` checks the serialized requests.
- **Settings or automatic triggers:** Read `settings.ts` and `tests/settings.test.ts`.
- **End-to-end changes:** Use the scripted provider in `tests/fixture.ts` for Pi request and branch cases. Run the checks in [DEV.md](DEV.md).
