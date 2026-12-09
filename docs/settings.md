# Settings

[README](../README.md) · [Edit-Script](edit-script.md)

Add a `context-reconstructor` object to your Pi `settings.json` or the project's `.pi/settings.json`. Pi merges these settings; run `/reload` after editing them.

```json
{
  "context-reconstructor": {
    "trigger": { "type": "context-threshold", "value": 80 },
    "noMidRunTrigger": true,
    "prefixMode": true,
    "summaryGuide": "Record open decisions and the next concrete step.",
    "protectedMessages": ["USER", "ASSISTANT", "SUMMARY", "TOOL:read"]
  }
}
```

## Automatic triggers

Reconstruction is requested when context size exceeds the selected threshold.

| `trigger.type` | `trigger.value` |
| --- | --- |
| `default` | Omit. Follow Pi's `compaction.enabled` and `reserveTokens`, including model overrides. |
| `context-threshold` | A percentage greater than `0` and at most `100`, such as `80` for 80% of the model's context window. |
| `context-tokens` | A positive integer, such as `80000` tokens. |
| `reserve-tokens` | A nonnegative integer, such as `16000` tokens to leave free. |
| `never` | Omit. Disable automatic reconstruction; `/reconstruct` remains available. |

Omitting `trigger` selects `default`. Pi still checks whether to compact before the extension can cancel it. To skip those native checks and keep automatic reconstruction, set `compaction.enabled` to `false` and choose an explicit threshold such as `context-threshold`.

The CLI flag overrides the threshold unless the trigger is `never`:

```sh
pi --reconstruct-threshold 80000
```

The extension must be loaded for this flag to be available. It accepts a positive integer.

Choose a threshold that leaves room for the planning instructions, index, and reply. Automatic reconstruction protects the latest user message and accepts only plans that reduce the estimated context size.

## Check timing

`noMidRunTrigger` defaults to `true`. Automatic checks happen before the first model request for a newly submitted user prompt and after the assistant finishes its full run, including continuations.

After an automatic reconstruction attempt, the extension will not retry with unchanged conversation history and the same model. It becomes eligible again when the conversation changes or you switch models.

Set it to `false` to check before every model request, including tool follow-ups and retries. In this mode there is no separate end-of-run check.

## Planning and prompt caching

`prefixMode` defaults to `true`.

| Mode | Planning request |
| --- | --- |
| `true` | Keep Pi's system instructions, tool definitions, and conversation, then append a user message containing the reconstruction guide and edit index. Reuse the conversation's cache settings. |
| `false` | Use a reconstruction-specific system prompt and the conversation, with no tool definitions and caching disabled. |

Both modes include past tool calls and results as evidence. Planning never executes tools or starts a new assistant turn. It follows Pi's model settings, image setting, transport, timeouts, and retry settings.

Cache reuse depends on the provider, the age and length of the shared conversation, and changes to the model, tools, or messages. See [result measurements](edit-script.md#results-and-cache-measurements) for the meaning of `CH` on a result card.

## Summary instructions

`summaryGuide` replaces the built-in summary instructions. Omit it to use the built-in guide, which asks for relevant goals, constraints, progress, decisions, next steps, and evidence. Set it to `""` to leave that section empty.

For a one-time focus, pass text to `/reconstruct` instead of changing settings.

## Protected messages

`protectedMessages` defaults to `[]`. Matching entries are marked `[protected]` in the edit index.

| Selector | Protects |
| --- | --- |
| `USER` | User messages |
| `ASSISTANT` | Assistant text |
| `SUMMARY` | Existing summaries |
| `TOOL:<name>` | Both calls and results for an exact, case-sensitive tool name |

`ASSISTANT` covers text rather than thinking blocks or tool calls. Pi's system entries are always protected.

Protection prevents edits to the selected entries. A range can still edit unprotected entries around them. A drop or truncation aimed entirely at protected entries rejects the draft.

## Invalid settings

Invalid values produce warnings in `[reconstruct]` cards. The affected option uses its default; invalid protected-message selectors are ignored. An invalid CLI threshold leaves the configured trigger in place.
