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

    test(`${api}: HTTP-date Retry-After header controls retry delay`, async t => {
        t.mock.method(Date, "now", () => Date.parse("Fri, 25 Dec 2026 15:00:00 GMT"));
        const delays: number[] = [];
        let calls = 0;

        t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void, ms?: number) => {
            delays.push(ms ?? 0);
            queueMicrotask(callback);
            return {} as NodeJS.Timeout;
        }) as typeof setTimeout);

        t.mock.method(globalThis, "fetch", async () => {
            calls++;
            return calls === 1
                ? Response.json({}, {
                    status: 429,
                    headers: {
                        "Retry-After": new Date(Date.now() + 10_000).toUTCString()
                    }
                })
                : Response.json(reply(useResponsesApi));
        });

        const model = createOpenAILanguageModel("key", "model", endpoint);
        model.retryPauseMs = 1000;

        assert.deepEqual(await model.complete("request"), success("reply"));
        assert.equal(calls, 2);
        assert.deepEqual(delays, [3000]);
    });

    for (const pause of [Infinity, NaN, -1, -Infinity]) {
        test(`${api}: preserves native timer input ${pause}`, async t => {
            const delays: number[] = [];
            let calls = 0;
            t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
                delays.push(ms!);
                queueMicrotask(callback);
                return {} as NodeJS.Timeout;
            }) as typeof setTimeout);
            t.mock.method(globalThis, "fetch", async () => {
                if (++calls === 1) throw new Error("temporary failure");
                return Response.json(reply(useResponsesApi));
            });
            const model = createOpenAILanguageModel("key", "model", endpoint);
            model.retryPauseMs = pause;
            model.timeoutMs = 0;
            assert.deepEqual(await model.complete("request"), success("reply"));
            assert.deepEqual(delays, [pause]);
        });
    }

    test(`${api}: splits extremely large finite pauses`, async t => {
        const delays: number[] = [];
        const stop = new Error("stop mocked timers");
        t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
            delays.push(ms!);
            if (delays.length === 2) throw stop;
            queueMicrotask(callback);
            return {} as NodeJS.Timeout;
        }) as typeof setTimeout);
        t.mock.method(globalThis, "fetch", async () => { throw new Error("temporary failure"); });
        const model = createOpenAILanguageModel("key", "model", endpoint);
        model.retryPauseMs = 1e100;
        model.timeoutMs = 0;
        await assert.rejects(model.complete("request"), stop);
        assert.deepEqual(delays, [2_147_483_647, 2_147_483_647]);
    });

    test(`${api}: long Retry-After waits in safe timer intervals`, async t => {
        const delays: number[] = [];
        const callbacks: Array<() => void> = [];
        let firstTimerScheduled!: () => void;
        const scheduled = new Promise<void>(resolve => { firstTimerScheduled = resolve; });
        let calls = 0;
        let completed = false;
        const now = Date.parse("Fri, 25 Dec 2026 15:00:00 GMT");
        t.mock.method(Date, "now", () => now);
        t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
            delays.push(ms ?? 0);
            callbacks.push(callback);
            firstTimerScheduled();
            return {} as NodeJS.Timeout;
        }) as typeof setTimeout);
        t.mock.method(globalThis, "fetch", async () => {
            calls++;
            return calls === 1
                ? Response.json({}, {
                    status: 429,
                    headers: { "Retry-After": new Date(now + 2_592_000_000).toUTCString() }
                })
                : Response.json(reply(useResponsesApi));
        });

        const model = createOpenAILanguageModel("key", "model", endpoint);
        model.retryPauseMs = 86_400_000;
        model.retryMaxAttempts = 30;
        model.timeoutMs = 0;
        const result = model.complete("request").then(value => { completed = true; return value; });
        await scheduled;
        assert.deepEqual(delays, [2_147_483_647]);
        assert.equal(calls, 1);
        assert.equal(completed, false);

        callbacks.shift()!();
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual(delays, [2_147_483_647, 444_516_353]);
        assert.ok(delays.every(delay => delay <= 2_147_483_647));
        assert.equal(delays.reduce((sum, delay) => sum + delay, 0), 2_592_000_000);
        assert.equal(calls, 1);
        assert.equal(completed, false);

        callbacks.shift()!();
        assert.deepEqual(await result, success("reply"));
        assert.equal(calls, 2);
    });

    for (const [header, expected, maxAttempts = 3] of [
        ["Mon, 01 Jan 0001 00:00:00 GMT", 1000],
        ["Mon Jan  1 00:00:00 0001", 1000],
        ["Mon, 01 Jan 1900 00:00:00 GMT", 0],
        ["Fri, 25 Dec 2026 14:59:59 GMT", 0],
        ["Fri, 25 Dec 2026 15:00:00 GMT", 0],
        ["Fri, 25 Dec 2026 15:00:02 GMT", 2000],
        ["Sunday, 06-Nov-94 08:49:37 GMT", 0],
        ["Sun Nov  6 08:49:37 1994", 0],
        ["Friday, 25-Dec-26 15:00:02 GMT", 2000],
        ["Friday, 25-Dec-76 15:00:00 GMT", 3000],
        ["Saturday, 25-Dec-76 15:00:00 GMT", 0],
        ["Sunday, 26-Dec-76 15:00:00 GMT", 0],
        ["Monday, 26-Dec-77 15:00:00 GMT", 0],
        ["Sunday, 26-Dec-77 15:00:00 GMT", 1000],
        ["Fri Dec 25 15:00:02 2026", 2000],
        ["Tue, 31 Feb 2026 15:00:00 GMT", 1000],
        ["Fri, 31 Apr 2026 15:00:00 GMT", 1000],
        ["Fri, 25 Dec 2026 25:00:00 GMT", 1000],
        ["Fri, 25 Dec 2026 15:60:00 GMT", 1000],
        ["Fri, 25 Dec 2026 15:00:61 GMT", 1000],
        ["Fri, 25 Dec 2026 15:00:60 GMT", 1000],
        ["Sat, 31 Dec 2016 23:59:60 GMT", 0],
        ["Tue, 30 Jun 2015 23:59:60 GMT", 0],
        ["Wed, 30 Jun 1982 23:59:60 GMT", 0],
        ["Saturday, 31-Dec-16 23:59:60 GMT", 0],
        ["Sat Dec 31 23:59:60 2016", 0],
        ["Sun, 31 Dec 2017 23:59:60 GMT", 1000],
        ["Sunday, 30-Jun-24 23:59:60 GMT", 1000],
        ["Sun Dec 31 23:59:60 2017", 1000],
        ["Sat, 31 Dec 2016 23:58:60 GMT", 1000],
        ["Sat, 31 Dec 2016 23:59:61 GMT", 1000],
        ["Thu, 25 Dec 2026 15:00:00 GMT", 1000],
        ["Fri, 25 Dec 2026 15:00:00 UTC", 1000],
        ["Tuesday, 31-Feb-26 15:00:00 GMT", 1000],
        ["Fri Apr 31 15:00:00 2026", 1000],
        ["10", 10000, 12],
        ["10.5", 10000, 12],
        ["10abc", 10000, 12],
        ["+10", 10000, 12],
        ["0x10", 0],
        [" 10 ", 10000, 12],
        ["1.5", 1000],
        ["5oops", 5000, 12],
        ["9".repeat(40), 3000],
        ["9".repeat(400), 1000],
        ["invalid", 1000],
        ["-1", 1000],
        ["0", 0],
        ["2", 2000],
        ["5", 3000],
    ] as ReadonlyArray<readonly [string, number, number?]>) {
        test(`${api}: Retry-After ${header}`, async t => {
            const delays: number[] = [];
            let calls = 0;
            t.mock.method(Date, "now", () => Date.parse("Fri, 25 Dec 2026 15:00:00 GMT"));
            t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
                delays.push(ms ?? 0);
                queueMicrotask(callback);
                return {} as NodeJS.Timeout;
            }) as typeof setTimeout);
            t.mock.method(globalThis, "fetch", async () => {
                calls++;
                return calls === 1
                    ? Response.json({}, { status: 429, headers: { "Retry-After": header } })
                    : Response.json(reply(useResponsesApi));
            });
            const model = createOpenAILanguageModel("key", "model", endpoint);
            model.retryPauseMs = 1000;
            model.retryMaxAttempts = maxAttempts;
            assert.deepEqual(await model.complete("request"), success("reply"));
            assert.equal(calls, 2);
            assert.deepEqual(delays, [expected]);
        });
    }

    test(`${api}: RFC850 date 50 years in the past`, async t => {
        t.mock.method(Date, "now", () => Date.parse("2150-01-01T00:00:00Z"));
        const delays: number[] = [];
        let calls = 0;
        t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
            delays.push(ms ?? 0);
            queueMicrotask(callback);
            return {} as NodeJS.Timeout;
        }) as typeof setTimeout);
        t.mock.method(globalThis, "fetch", async () => {
            calls++;
            return calls === 1
                ? Response.json({}, { status: 429, headers: { "Retry-After": "Friday, 01-Jan-00 00:00:00 GMT" } })
                : Response.json(reply(useResponsesApi));
        });

        const model = createOpenAILanguageModel("key", "model", endpoint);
        model.retryPauseMs = 1000;
        assert.deepEqual(await model.complete("request"), success("reply"));
        assert.equal(calls, 2);
        assert.deepEqual(delays, [0]);
    });

    test(`${api}: RFC850 year rolls forward across the century`, async t => {
        t.mock.method(Date, "now", () => Date.parse("2151-01-01T00:00:00Z"));
        const delays: number[] = [];
        let calls = 0;
        t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
            delays.push(ms ?? 0);
            queueMicrotask(callback);
            return {} as NodeJS.Timeout;
        }) as typeof setTimeout);
        t.mock.method(globalThis, "fetch", async () => {
            calls++;
            return calls === 1
                ? Response.json({}, { status: 429, headers: { "Retry-After": "Wednesday, 01-Jan-00 00:00:00 GMT" } })
                : Response.json(reply(useResponsesApi));
        });

        const model = createOpenAILanguageModel("key", "model", endpoint);
        model.retryPauseMs = 1000;
        assert.deepEqual(await model.complete("request"), success("reply"));
        assert.equal(calls, 2);
        assert.deepEqual(delays, [3000]);
    });

    for (const [label, now, header, expected] of [
        ["future within 50 years", "2150-12-25T15:00:00Z", "Wednesday, 01-Jan-00 00:00:00 GMT", 3000],
        ["past at the lower boundary", "2150-12-25T15:00:00Z", "Friday, 01-Jan-00 00:00:00 GMT", 0],
        ["exactly 50 years ahead", "2150-12-25T15:00:00Z", "Thursday, 25-Dec-00 15:00:00 GMT", 3000],
        ["beyond 50 years", "2150-12-25T15:00:00Z", "Friday, 26-Dec-00 15:00:00 GMT", 1000],
        ["March 1 noon is beyond the cutoff on leap day", "2028-02-29T23:59:59Z", "Tuesday, 01-Mar-78 12:00:00 GMT", 1000],
        ["March 1 noon is still beyond the cutoff at midnight", "2028-03-01T00:00:00Z", "Tuesday, 01-Mar-78 12:00:00 GMT", 1000],
        ["March 1 noon is exactly at the cutoff", "2028-03-01T12:00:00Z", "Tuesday, 01-Mar-78 12:00:00 GMT", 3000],
        ["leap day in the next century", "2350-12-25T15:00:00Z", "Tuesday, 29-Feb-00 00:00:00 GMT", 3000],
        ["past leap day", "2050-12-25T15:00:00Z", "Tuesday, 29-Feb-00 00:00:00 GMT", 0],
        ["invalid leap day weekday", "2050-12-25T15:00:00Z", "Wednesday, 29-Feb-00 00:00:00 GMT", 1000],
    ] as const) {
        test(`${api}: RFC850 ${label}`, async t => {
            t.mock.method(Date, "now", () => Date.parse(now));
            const delays: number[] = [];
            let calls = 0;
            t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
                delays.push(ms ?? 0);
                queueMicrotask(callback);
                return {} as NodeJS.Timeout;
            }) as typeof setTimeout);
            t.mock.method(globalThis, "fetch", async () => {
                calls++;
                return calls === 1
                    ? Response.json({}, { status: 429, headers: { "Retry-After": header } })
                    : Response.json(reply(useResponsesApi));
            });

            const model = createOpenAILanguageModel("key", "model", endpoint);
            model.retryPauseMs = 1000;
            assert.deepEqual(await model.complete("request"), success("reply"));
            assert.equal(calls, 2);
            assert.deepEqual(delays, [expected]);
        });
    }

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
