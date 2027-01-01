import assert from "node:assert/strict";
import { test, TestContext } from "node:test";
import {
    createOpenAILanguageModel, createOpenAILanguageModelFromClient, createJsonTranslator,
    success, error, TypeChatJsonValidator, TypeChatLanguageModel, ChatCompletionClient
} from "../dist/index.js";

// A Chat Completions reply that stops at the token limit (finish_reason "length") is not a completed
// response. It is reported as a failure instead of being parsed, so no repair request is sent for it.

type Payload = { name: string };
const validator: TypeChatJsonValidator<Payload> = {
    getSchemaText: () => "export interface Payload { name: string; }",
    getTypeName: () => "Payload",
    validate: value => "name" in value && typeof value.name === "string" ? success({ name: value.name }) : error("bad name")
};
const complete = '{"name":"Ada"}';
const partial = '{"name":"Al';

function chatBody(content: string, finishReason?: unknown, fields: Record<string, unknown> = {}) {
    return {
        choices: [{ index: 0, message: { role: "assistant", content }, ...(finishReason === undefined ? {} : { finish_reason: finishReason }), ...fields }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    };
}

function httpModel(t: TestContext, bodies: unknown[]) {
    let calls = 0;
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(bodies[Math.min(calls++, bodies.length - 1)]));
    return { model: createOpenAILanguageModel("test", "test", "https://example.test/v1/chat/completions"), fetch };
}

function clientModel(bodies: unknown[]) {
    const requests: unknown[] = [];
    const client: ChatCompletionClient = {
        chat: {
            completions: {
                async create(params) {
                    requests.push(params);
                    return bodies[Math.min(requests.length, bodies.length) - 1];
                }
            }
        }
    };
    return { model: createOpenAILanguageModelFromClient(client, "test"), requests };
}

test("HTTP Chat Completions: a reply cut off at the token limit is a failure that keeps the partial text and usage", async t => {
    const { model, fetch } = httpModel(t, [chatBody(partial, "length")]);
    const result = await model.complete("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was not completed: length");
    assert.equal(result.responseText, partial);
    assert.deepEqual(result.metadata?.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    assert.equal(fetch.mock.callCount(), 1);
});

test("HTTP Chat Completions: the translator sends no repair request for a reply cut off at the token limit", async t => {
    const { model, fetch } = httpModel(t, [chatBody(partial, "length"), chatBody(complete, "stop")]);
    const result = await createJsonTranslator(model, validator).translate("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was not completed: length");
    assert.equal(result.responseText, partial);
    assert.equal(fetch.mock.callCount(), 1);
});

test("client Chat Completions: a reply cut off at the token limit sends no repair request", async () => {
    const { model, requests } = clientModel([chatBody(partial, "length"), chatBody(complete, "stop")]);
    const result = await createJsonTranslator(model as TypeChatLanguageModel, validator).translate("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was not completed: length");
    assert.equal(result.responseText, partial);
    assert.equal(requests.length, 1);
});

for (const [name, finishReason] of [["stop", "stop"], ["no finish_reason", undefined], ["null finish_reason", null]] as const) {
    test(`HTTP Chat Completions: ${name} still succeeds`, async t => {
        const { model } = httpModel(t, [chatBody(complete, finishReason)]);
        const result = await model.complete("request");
        assert.ok(result.success);
        assert.equal(result.data, complete);
    });
}

test("client Chat Completions: stop still succeeds", async () => {
    const { model } = clientModel([chatBody(complete, "stop")]);
    const result = await createJsonTranslator(model as TypeChatLanguageModel, validator).translate("request");
    assert.ok(result.success);
    assert.deepEqual(result.data, { name: "Ada" });
});

test("HTTP Chat Completions: content filtering keeps its existing failure", async t => {
    const { model } = httpModel(t, [chatBody(complete, "content_filter")]);
    const result = await model.complete("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was filtered or refused.");
});

test("HTTP Chat Completions: filtering reported with a length finish_reason keeps its existing failure", async t => {
    const { model } = httpModel(t, [chatBody(partial, "length", { content_filter_results: { hate: { filtered: true, severity: "high" } } })]);
    const result = await model.complete("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was filtered or refused.");
});
