import assert from "node:assert/strict";
import { test, TestContext } from "node:test";
import {
    createOpenAILanguageModel, createOpenAILanguageModelFromClient, createJsonTranslator,
    success, error, TypeChatJsonValidator, TypeChatLanguageModel, ResponsesClient
} from "../dist/index.js";

// A Responses API reply whose output stops partway through is not a completed response. It is reported
// as a failure instead of being parsed, so the translator does not send a repair request for it.

type Payload = { name: string };
const validator: TypeChatJsonValidator<Payload> = {
    getSchemaText: () => "export interface Payload { name: string; }",
    getTypeName: () => "Payload",
    validate: value => "name" in value && typeof value.name === "string" ? success({ name: value.name }) : error("bad name")
};
const complete = '{"name":"Ada"}';
const partial = '{"name":"Al';

function responseBody(text: string, fields: Record<string, unknown> = {}) {
    return {
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        ...fields
    };
}

const truncated = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };

function httpModel(t: TestContext, bodies: unknown[]) {
    let calls = 0;
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(bodies[Math.min(calls++, bodies.length - 1)]));
    return { model: createOpenAILanguageModel("test", "test", "https://example.test/v1/responses"), fetch };
}

function clientModel(bodies: unknown[]) {
    const requests: unknown[] = [];
    const client: ResponsesClient = {
        responses: {
            async create(params) {
                requests.push(params);
                return bodies[Math.min(requests.length, bodies.length) - 1];
            }
        }
    };
    return { model: createOpenAILanguageModelFromClient(client, "test", { useResponsesApi: true }), requests };
}

test("HTTP Responses: incomplete output is a failure that keeps the partial text and usage", async t => {
    const { model, fetch } = httpModel(t, [responseBody(partial, truncated)]);
    const result = await model.complete("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was not completed: max_output_tokens");
    assert.equal(result.responseText, partial);
    assert.deepEqual(result.metadata?.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    assert.equal(fetch.mock.callCount(), 1);
});

test("HTTP Responses: the translator sends no repair request for incomplete output", async t => {
    const { model, fetch } = httpModel(t, [responseBody(partial, truncated), responseBody(complete)]);
    const result = await createJsonTranslator(model, validator).translate("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was not completed: max_output_tokens");
    assert.equal(fetch.mock.callCount(), 1);
});

for (const [name, fields, reason] of [
    ["failed status", { status: "failed" }, "failed"],
    ["cancelled status", { status: "cancelled" }, "cancelled"],
    ["in_progress status", { status: "in_progress" }, "in_progress"],
    ["incomplete status without details", { status: "incomplete" }, "incomplete"],
    ["incomplete details without a status", { incomplete_details: { reason: "max_output_tokens" } }, "max_output_tokens"],
    ["incomplete details without a reason", { status: "incomplete", incomplete_details: {} }, "incomplete"],
    ["non-string status", { status: 1 }, "unknown"]
] as const) {
    test(`HTTP Responses: ${name} is a failure`, async t => {
        const { model, fetch } = httpModel(t, [responseBody(complete, fields)]);
        const result = await model.complete("request");
        assert.ok(!result.success);
        assert.equal(result.message, `REST API response was not completed: ${reason}`);
        assert.equal(fetch.mock.callCount(), 1);
    });
}

for (const [name, fields] of [
    ["completed status", { status: "completed", incomplete_details: null }],
    ["no status", {}],
    ["null status", { status: null }]
] as const) {
    test(`HTTP Responses: ${name} still succeeds`, async t => {
        const { model } = httpModel(t, [responseBody(complete, fields)]);
        const result = await model.complete("request");
        assert.ok(result.success);
        assert.equal(result.data, complete);
    });
}

test("HTTP Responses: content filtering keeps its existing failure", async t => {
    const { model } = httpModel(t, [responseBody(complete, { status: "incomplete", incomplete_details: { reason: "content_filter" } })]);
    const result = await model.complete("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was filtered or refused.");
});

test("client Responses: incomplete output is a failure and the translator sends no repair request", async () => {
    const { model, requests } = clientModel([responseBody(partial, truncated), responseBody(complete)]);
    const translator = createJsonTranslator(model as TypeChatLanguageModel, validator);
    const result = await translator.translate("request");
    assert.ok(!result.success);
    assert.equal(result.message, "REST API response was not completed: max_output_tokens");
    assert.equal(result.responseText, partial);
    assert.equal(requests.length, 1);
});

test("client Responses: completed output still succeeds", async () => {
    const { model } = clientModel([responseBody(complete, { status: "completed" })]);
    const result = await createJsonTranslator(model as TypeChatLanguageModel, validator).translate("request");
    assert.ok(result.success);
    assert.deepEqual(result.data, { name: "Ada" });
});

test("Chat Completions: a status field does not change the result", async t => {
    t.mock.method(globalThis, "fetch", async () => Response.json({
        status: "incomplete", choices: [{ message: { content: complete } }]
    }));
    const result = await createOpenAILanguageModel("test", "test", "https://example.test/v1/chat/completions").complete("request");
    assert.ok(result.success);
    assert.equal(result.data, complete);
});

// A malformed incomplete_details value still marks the reply as incomplete.
for (const details of ["max_output_tokens", ["max_output_tokens"], 0, false] as const) {
    const label = JSON.stringify(details);

    test(`HTTP Responses: incomplete_details ${label} without a status sends no repair request`, async t => {
        const { model, fetch } = httpModel(t, [responseBody(partial, { incomplete_details: details }), responseBody(complete)]);
        const result = await createJsonTranslator(model, validator).translate("request");
        assert.ok(!result.success);
        assert.equal(result.message, "REST API response was not completed: unknown");
        assert.equal(result.responseText, partial);
        assert.equal(fetch.mock.callCount(), 1);
    });

    test(`client Responses: incomplete_details ${label} without a status sends no repair request`, async () => {
        const { model, requests } = clientModel([responseBody(partial, { incomplete_details: details }), responseBody(complete)]);
        const result = await createJsonTranslator(model as TypeChatLanguageModel, validator).translate("request");
        assert.ok(!result.success);
        assert.equal(result.message, "REST API response was not completed: unknown");
        assert.equal(requests.length, 1);
    });
}

// The partial text of an incomplete reply keeps every output_text fragment, in order.
const splitAcrossParts = {
    ...truncated,
    output: [{ type: "message", role: "assistant", content: [
        { type: "output_text", text: '{"name":' },
        { type: "output_text", text: '"Al' }
    ] }]
};
const splitAcrossMessages = {
    ...truncated,
    output: [
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: '{"name":' }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: '"Al' }] }
    ]
};

for (const [name, body] of [["parts", splitAcrossParts], ["messages", splitAcrossMessages]] as const) {
    test(`HTTP Responses: incomplete output keeps text split across ${name}`, async t => {
        const { model } = httpModel(t, [body]);
        const result = await model.complete("request");
        assert.ok(!result.success);
        assert.equal(result.message, "REST API response was not completed: max_output_tokens");
        assert.equal(result.responseText, '{"name":"Al');
    });

    test(`client Responses: incomplete output keeps text split across ${name}`, async () => {
        const { model } = clientModel([body]);
        const result = await model.complete("request");
        assert.ok(!result.success);
        assert.equal(result.responseText, '{"name":"Al');
    });
}

// A completed reply keeps every output_text fragment too, not just the first part or message.
for (const [name, body] of [["parts", splitAcrossParts], ["messages", splitAcrossMessages]] as const) {
    const completed = { ...body, status: "completed", incomplete_details: null };
    const expected = '{"name":"Al';

    test(`HTTP Responses: completed output keeps text split across ${name}`, async t => {
        const { model } = httpModel(t, [completed]);
        const result = await model.complete("request");
        assert.ok(result.success);
        assert.equal(result.data, expected);
    });

    test(`client Responses: completed output keeps text split across ${name}`, async () => {
        const { model } = clientModel([completed]);
        const result = await model.complete("request");
        assert.ok(result.success);
        assert.equal(result.data, expected);
    });
}

test("HTTP Responses: completed replies with null incomplete_details are unchanged", async t => {
    const { model } = httpModel(t, [responseBody(complete, { incomplete_details: null })]);
    const result = await model.complete("request");
    assert.ok(result.success);
    assert.equal(result.data, complete);
});

// A completed reply must not drop a malformed output_text part and succeed on
// the remaining fragments: missing or non-string text is a format error.
const malformedParts: [string, Record<string, unknown>][] = [
    ["non-string text", { type: "output_text", text: 0 }],
    ["null text", { type: "output_text", text: null }],
    ["missing text", { type: "output_text" }]
];

for (const [name, malformedPart] of malformedParts) {
    const completed = {
        status: "completed", incomplete_details: null,
        output: [{ type: "message", role: "assistant", content: [
            { type: "output_text", text: '{"qty":1' },
            malformedPart,
            { type: "output_text", text: "2}" }
        ] }]
    };

    test(`HTTP Responses: completed output with ${name} between valid fragments is a format error`, async t => {
        const { model } = httpModel(t, [completed]);
        const result = await model.complete("request");
        assert.ok(!result.success);
        assert.ok(result.message.startsWith("REST API unexpected response format:"));
    });

    test(`client Responses: completed output with ${name} between valid fragments is a format error`, async () => {
        const { model } = clientModel([completed]);
        const result = await model.complete("request");
        assert.ok(!result.success);
        assert.ok(result.message.startsWith("REST API unexpected response format:"));
    });

    const incomplete = { ...completed, ...truncated };

    test(`HTTP Responses: incomplete output with ${name} keeps the valid fragments`, async t => {
        const { model } = httpModel(t, [incomplete]);
        const result = await model.complete("request");
        assert.ok(!result.success);
        assert.equal(result.message, "REST API response was not completed: max_output_tokens");
        assert.equal(result.responseText, '{"qty":12}');
    });

    test(`client Responses: incomplete output with ${name} keeps the valid fragments`, async () => {
        const { model } = clientModel([incomplete]);
        const result = await model.complete("request");
        assert.ok(!result.success);
        assert.equal(result.message, "REST API response was not completed: max_output_tokens");
        assert.equal(result.responseText, '{"qty":12}');
    });
}
