/** Send real Pi adapter requests to local scripted HTTP responses and compare the wire payloads. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createProvider, hasApi, type Api, type Model, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import * as anthropic from "@earendil-works/pi-ai/api/anthropic-messages";
import * as responses from "@earendil-works/pi-ai/api/openai-responses";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { fixture } from "./fixture.ts";

type AnthropicBody = {
  model: string;
  messages: { role: string; content: { type: string; text?: string; cache_control?: unknown }[] }[];
  thinking?: unknown;
  thread?: { type: string };
  tools: { name: string }[];
};

function sse(events: { type: string }[]): Response {
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function providerWithFetch<T extends Api>(
  testModel: Model<T>, streamSimple: StreamFunction<T, SimpleStreamOptions>, fetch: typeof globalThis.fetch,
) {
  const stream: StreamFunction<Api, SimpleStreamOptions> = (model, context, options) => {
    assert.ok(hasApi(model, testModel.api));
    return streamSimple(model, context, { ...options, fetch });
  };
  return createProvider({
    id: testModel.provider, name: "Local HTTP adapter", models: [testModel],
    auth: { apiKey: {
      name: "Test key", login: async () => ({ type: "api_key", key: "test" }),
      resolve: async () => ({ auth: { apiKey: "test" } }),
    } },
    api: { stream, streamSimple: stream },
  });
}

function anthropicReply(id: string, model: string, text: string, cacheRead = 0): Response {
  const events = [
    { type: "message_start", message: { id, model, usage: {
      input_tokens: 1800, output_tokens: 0, cache_read_input_tokens: cacheRead,
    } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 32 } },
    { type: "message_stop" },
  ];
  return sse(events);
}

test("Anthropic planning keeps the serialized prefix and its cache marker, even after a late context change", async () => {
  const bodies: AnthropicBody[] = [];
  const catalog = anthropicProvider();
  const base = catalog.getModels().find((model) => model.id === "claude-opus-4-7")!;
  const model: Model<"anthropic-messages"> = { ...base, provider: "test-anthropic" };
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as AnthropicBody;
    bodies.push(body);
    const response = bodies.length === 1 ? "Evidence only." : "#2 start\n#2 truncate :Evidence.";
    return anthropicReply(`local-${bodies.length}`, model.id, response, bodies.length === 1 ? 0 : 1150);
  };
  const provider = providerWithFetch(model, anthropic.streamSimple, fetch);
  const { session, errors, chat } = await fixture(false, undefined, undefined, undefined, {
    provider, model, extensions: [(pi) => {
      pi.on("context_with_system", ({ messages }) => {
        const [system, ...rest] = messages;
        assert.equal(system.role, "system");
        if (system.role === "system") return { messages: [{ ...system, content: "Late system instructions." }, ...rest] };
      });
      pi.on("before_provider_request", ({ payload }) => ({ ...(payload as object), metadata: { user_id: "native-hook" } }));
    }],
  });
  try {
    session.setActiveToolsByName(["read", "bash"]);
    session.setThinkingLevel("high");
    await session.prompt("Inspect the evidence.");
    assert.equal(session.getContextUsage()?.tokens, 1832);
    await session.prompt("/reconstruct");
    assert.equal(bodies.length, 2);
    const [{ messages: main, thread, ...mainSettings }, { messages: planning, ...planningSettings }] = bodies;
    assert.equal(thread?.type, "create");
    assert.equal(bodies[1].thread, undefined);
    assert.deepEqual(planningSettings, mainSettings);
    assert.deepEqual(planningSettings.tools.map((tool) => tool.name), ["read", "bash"]);
    assert.ok(planningSettings.thinking);
    assert.match(JSON.stringify(planningSettings), /Late system instructions\./);
    assert.match(JSON.stringify(planningSettings), /native-hook/);
    assert.ok(main.at(-1)?.content.at(-1)?.cache_control);
    assert.deepEqual(planning.slice(0, main.length), main);
    assert.equal(planning.at(-2)?.role, "assistant");
    assert.equal(planning.at(-2)?.content[0].text, "Evidence only.");
    assert.match(planning.at(-1)?.content[0].text ?? "", /Compaction Hint:/);
    assert.equal(planning.at(-1)?.content[0].cache_control, undefined);
    assert.match(chat.at(-1) ?? "", /Context reconstructed:.*compressed\.\s+\(CH62\.8%\)/s);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});

test("OpenAI Responses planning keeps the request key and native input prefix", async () => {
  const catalog = openaiProvider();
  const base = catalog.getModels().find((model) => model.id === "gpt-5.4")!;
  assert.ok(hasApi(base, "openai-responses"));
  const model = { ...base, provider: "test-responses" };
  const bodies: { input: unknown[]; prompt_cache_key: string; tools: { name: string }[]; reasoning: { effort: string } }[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const id = `local${bodies.length}`;
    const text = bodies.length === 1 ? "Evidence only." : "#2 start\n#2 truncate :Evidence.";
    const item = { type: "message", role: "assistant", id: `msg_${id}`, content: [{ type: "output_text", text }] };
    const response = { id, model: model.id, status: "completed", output: [item], usage: { input_tokens: 1800, output_tokens: 32 } };
    const events = [
      { type: "response.created", response },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ];
    return sse(events);
  };
  const provider = providerWithFetch(model, responses.streamSimple, fetch);
  const { session, manager, errors, chat } = await fixture(false, undefined, undefined, undefined, { provider, model });
  try {
    session.setActiveToolsByName(["read"]);
    session.setThinkingLevel("high");
    await session.prompt("Inspect the evidence.");
    await session.prompt("/reconstruct");
    assert.equal(bodies.length, 2);
    const [{ input: main, ...mainSettings }, { input: planning, ...planningSettings }] = bodies;
    assert.equal(planningSettings.prompt_cache_key, manager.getSessionId());
    assert.deepEqual(planningSettings, mainSettings);
    assert.equal(planningSettings.reasoning.effort, "high");
    assert.deepEqual(planningSettings.tools.map((tool) => tool.name), ["read"]);
    assert.deepEqual(planning.slice(0, main.length), main);
    assert.equal(planning.length, main.length + 2);
    assert.match(JSON.stringify(planning.at(-2)), /Evidence only\./);
    assert.match(JSON.stringify(planning.at(-1)), /Compaction Hint:/);
    assert.match(chat.at(-1) ?? "", /Context reconstructed:.*compressed\.\s+\(CH0\.0%\)/s);
    assert.deepEqual(errors, []);
  } finally {
    session.dispose();
  }
});
