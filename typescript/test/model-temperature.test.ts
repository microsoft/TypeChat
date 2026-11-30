import assert from "node:assert/strict";
import { test } from "node:test";
import {
    ChatCompletionClient, ResponsesClient, TypeChatLanguageModel,
    createAzureOpenAILanguageModel, createJsonTranslator, createLanguageModel,
    createOpenAILanguageModel, createOpenAILanguageModelFromClient, error, success,
} from "../dist/index.js";

function reply(useResponsesApi: boolean, text = "reply") {
    return useResponsesApi
        ? { output: [{ type: "message", content: [{ type: "output_text", text }] }] }
        : { choices: [{ message: { content: text } }] };
}

for (const useResponsesApi of [false, true]) {
    const api = useResponsesApi ? "responses" : "chat";
    const endpoint = `https://adatum.com/${useResponsesApi ? "responses" : "chat/completions"}`;
    const kinds = ["openai-key", "openai-token", "env-openai", "client"];
    if (!useResponsesApi) kinds.push("azure-key", "azure-token", "env-azure");

    for (const kind of kinds) {
        for (const temperature of [undefined, 0, 0.5, 1, 2, null]) {
            test(`${kind} ${api}: temperature ${temperature === undefined ? "default" : temperature}`, async t => {
                const requests: string[] = [];
                t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
                    assert.ok(typeof init?.body === "string");
                    requests.push(init.body);
                    return Response.json(reply(useResponsesApi));
                });
                const client: ChatCompletionClient & ResponsesClient = {
                    chat: { completions: {
                        async create(request) {
                            requests.push(JSON.stringify(request));
                            return reply(false);
                        }
                    } },
                    responses: {
                        async create(request) {
                            requests.push(JSON.stringify(request));
                            return reply(true);
                        }
                    }
                };
                const options = { useResponsesApi, ...(temperature === undefined ? {} : { temperature }) };
                let model: Pick<TypeChatLanguageModel, "complete">;
                switch (kind) {
                    case "openai-key":
                        model = createOpenAILanguageModel("key", "model", endpoint, "", options);
                        break;
                    case "openai-token":
                        model = createOpenAILanguageModel(undefined, "model", endpoint, "", {
                            ...options, tokenProvider: async () => "test-token"
                        });
                        break;
                    case "azure-key":
                        model = createAzureOpenAILanguageModel("key", endpoint, options);
                        break;
                    case "azure-token":
                        model = createAzureOpenAILanguageModel(undefined, endpoint, {
                            ...options, tokenProvider: () => "test-token"
                        });
                        break;
                    case "env-openai":
                        model = createLanguageModel({
                            OPENAI_API_KEY: "key", OPENAI_MODEL: "model", OPENAI_ENDPOINT: endpoint
                        }, options);
                        break;
                    case "env-azure":
                        model = createLanguageModel({
                            AZURE_OPENAI_API_KEY: "key", AZURE_OPENAI_ENDPOINT: endpoint
                        }, options);
                        break;
                    case "client":
                        model = createOpenAILanguageModelFromClient(client, "model", options);
                        break;
                    default:
                        throw new Error(`Unexpected factory ${kind}`);
                }
                assert.deepEqual(await model.complete("request"), success("reply"));
                assert.equal(requests.length, 1);
                const body = JSON.parse(requests[0]);
                if (temperature === null) {
                    assert.equal("temperature" in body, false);
                } else {
                    assert.equal(body.temperature, temperature ?? 0);
                }
                assert.equal("messages" in body, !useResponsesApi);
                assert.equal("input" in body, useResponsesApi);
            });
        }
    }

    test(`${api}: omission is preserved across HTTP retries`, async t => {
        const requests: string[] = [];
        t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
            assert.ok(typeof init?.body === "string");
            requests.push(init.body);
            return requests.length === 1
                ? Response.json({}, { status: 429 })
                : Response.json(reply(useResponsesApi));
        });
        const model = createOpenAILanguageModel("key", "model", endpoint, "", { temperature: null });
        model.retryPauseMs = 0;
        assert.deepEqual(await model.complete("request"), success("reply"));
        assert.equal(requests.length, 2);
        assert.ok(requests.every(body => !("temperature" in JSON.parse(body))));
    });

    test(`${api}: unsupported temperature errors do not silently change the request`, async t => {
        let calls = 0;
        t.mock.method(globalThis, "fetch", async () => {
            calls++;
            return Response.json({ error: { code: "unsupported_value", param: "temperature" } }, { status: 400 });
        });
        const model = createOpenAILanguageModel("key", "model", endpoint);
        assert.ok(!(await model.complete("request")).success);
        assert.equal(calls, 1);
    });

    for (const attemptRepair of [false, true]) {
        test(`${api}: omission survives translation with repair ${attemptRepair}`, async () => {
            const requests: object[] = [];
            const complete = async (request: object) => {
                requests.push(request);
                return reply(useResponsesApi, requests.length === 1 ? '{"value":"bad"}' : '{"value":42}');
            };
            const chat: ChatCompletionClient = { chat: { completions: { create: complete } } };
            const responses: ResponsesClient = { responses: { create: complete } };
            const model = useResponsesApi
                ? createOpenAILanguageModelFromClient(responses, "model", { useResponsesApi: true, temperature: null })
                : createOpenAILanguageModelFromClient(chat, "model", { temperature: null });
            const translator = createJsonTranslator(model, {
                getTypeName: () => "Answer",
                getSchemaText: () => "type Answer = { value: number };",
                validate: data => "value" in data && typeof data.value === "number"
                    ? success({ value: data.value })
                    : error("Expected a numeric value.")
            });
            translator.attemptRepair = attemptRepair;
            const result = await translator.translate("Return a value.");
            assert.equal(result.success, attemptRepair);
            assert.equal(requests.length, attemptRepair ? 2 : 1);
            assert.ok(requests.every(request => !("temperature" in request)));
        });
    }
}

for (const temperature of [NaN, Infinity, -Infinity]) {
    test(`invalid temperature ${temperature} is rejected before creating a request`, () => {
        const chat: ChatCompletionClient = { chat: { completions: {
            async create() { throw new Error("Must not call client"); }
        } } };
        const responses: ResponsesClient = { responses: {
            async create() { throw new Error("Must not call client"); }
        } };
        const options = { temperature };
        const factories = [
            () => createOpenAILanguageModel("key", "model", undefined, "", options),
            () => createOpenAILanguageModel(undefined, "model", undefined, "", { ...options, tokenProvider: () => "token" }),
            () => createAzureOpenAILanguageModel("key", "https://adatum.com/chat/completions", options),
            () => createLanguageModel({ OPENAI_API_KEY: "key", OPENAI_MODEL: "model" }, options),
            () => createOpenAILanguageModelFromClient(chat, "model", options),
            () => createOpenAILanguageModelFromClient(responses, "model", { ...options, useResponsesApi: true }),
        ];
        for (const factory of factories) {
            assert.throws(factory, /Temperature must be a finite number or null/);
        }
    });
}
