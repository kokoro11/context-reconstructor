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
    "protectedMessages": ["USER", "ASSISTANT:end", "SUMMARY", "TOOL:read"]
  }
}
```

## Automatic triggers

Reconstruction is requested when context size exceeds the selected threshold.

| `trigger.type` | `trigger.value` |
| --- | --- |
| `default` | Omit. Follow Pi's `compaction.enabled` and `reserveTokens`, including model overrides. |
| `context-threshold` | A percentage greater than `0` and at most `100`, such as `80` for 80% of the context window. |
| `context-tokens` | A positive integer. Automatic reconstruction is triggered when the context window grows larger than this value. |
| `reserve-tokens` | A nonnegative integer. Automatic reconstruction is triggered when the remaining context window falls below this value. |
| `never` | Omit. Disable automatic reconstruction; `/reconstruct` remains available. |

Omitting `trigger` selects `default`. Pi still checks whether to compact before the extension can cancel it. To skip those native checks and keep automatic reconstruction, set `compaction.enabled` to `false` and choose an explicit threshold such as `context-threshold`.

Choose a threshold that leaves room for the planning instructions, index, and reply.

## Check timing

`noMidRunTrigger` defaults to `true`. Automatic checks happen before the first model request for a newly submitted user prompt and after the assistant finishes its full run, including continuations.

After an automatic reconstruction attempt, the extension will not retry with unchanged conversation history and the same model. It becomes eligible again when the conversation changes or you switch models.

Set it to `false` to check before every model request, including tool follow-ups and retries. In this mode there is no separate end-of-run check.

Before sending a request, automatic reconstruction builds its index from the messages already prepared for that request. After a reply, automatic reconstruction uses the saved conversation on the active branch, just like `/reconstruct`.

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

`protectedMessages` defaults to `[]`. You can combine selectors. Matching entries are marked `[protected]` in the edit index, including the `/reconstruct-ctx` preview.

| Selector | Protects |
| --- | --- |
| `USER` | User messages |
| `ASSISTANT` | All assistant text |
| `ASSISTANT:mid` | Assistant text from replies that request tools, reach the output limit, or otherwise do not finish normally |
| `ASSISTANT:end` | Assistant text from replies that finished normally |
| `THINK` | All thinking entries |
| `SUMMARY` | Existing summaries |
| `TOOL` | All tool calls and results |
| `TOOL:<name>` | Both calls and results for an exact, case-sensitive tool name |

Pi records why each reply stopped. `stop` matches `ASSISTANT:end`; every other reason matches `ASSISTANT:mid`. For example, `length` means the model reached its output limit and stopped generating. Shortening an old reply during reconstruction leaves its recorded reason unchanged.

Adding a selector protects matching entries in future plans and leaves past edits in place. Pi's system entries are always protected. See the [Edit-Script validation rules](edit-script.md#validation-and-retries) for how edits that target protected entries are handled.

## Invalid settings

Invalid values produce warnings in `[reconstruct]` cards. The affected option uses its default; invalid protected-message selectors are ignored.
