import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { z } from "zod";
import {
    createJsonTranslator, error, getData, success,
    Result, TypeChatJsonValidator, TypeChatLanguageModel, PromptSection
} from "../dist/index.js";
import { createModuleTextFromProgram, createTypeScriptJsonValidator } from "../dist/ts/index.js";
import { createZodJsonValidator } from "../dist/zod/index.js";

type Example = { value: number };
type IsUnknown<T> = unknown extends T ? keyof T extends never ? true : false : false;

class GetterFailure {
    get success(): false { return false; }
    get message() { return "custom"; }
    get data(): unknown { return null; }
    get responseText() { return ""; }
}

function exampleValidator(): TypeChatJsonValidator<Example> {
    return {
        getSchemaText: () => "export interface Example { value: number; }",
        getTypeName: () => "Example",
        validate: value => "value" in value && typeof value.value === "number" ?
            success({ value: value.value }) : error("value must be a number")
    };
}

function translatorFor(responses: Result<string>[], validator = exampleValidator()) {
    const prompts: (string | PromptSection[])[] = [];
    let index = 0;
    const model: TypeChatLanguageModel = {
        async complete(prompt) {
            prompts.push(typeof prompt === "string" ? prompt : [...prompt]);
            const response = responses[index++];
            if (!response) {
                throw new Error("Unexpected model call");
            }
            return response;
        }
    };
    return { translator: createJsonTranslator(model, validator), prompts };
}

describe("failure result contract", () => {
    it("preserves the shape of message-only failures", () => {
        assert.deepEqual(error("failed"), { success: false, message: "failed" });
    });

    for (const data of [null, false, 0, "", undefined]) {
        it(`retains an explicitly supplied ${String(data)} payload`, () => {
            const result = error("failed", { data });
            assert.ok("data" in result);
            assert.equal(result.data, data);
        });
    }

    it("keeps failure data unknown and getData throwing", () => {
        const result = error("invalid", { data: { value: "invalid" } });
        const isUnknown: IsUnknown<typeof result.data> = true;
        assert.equal(isUnknown, true);
        assert.throws(() => getData(result), /invalid/);
    });

    it("preserves typed successful results", () => {
        const result = success({ value: 42 });
        const value: number = result.data.value;
        assert.equal(value, 42);
        assert.deepEqual(getData(result), { value: 42 });
    });

    it("retains an empty response text", () => {
        assert.equal(error("failed", { responseText: "" }).responseText, "");
    });

    it("accepts failure details supplied through getters", () => {
        assert.deepEqual(error("failed", new GetterFailure()), {
            success: false, message: "failed", data: null, responseText: ""
        });
    });
});

describe("direct validator failure payloads", () => {
    it("rejects non-finite values rather than validating them as null", t => {
        const validator = createTypeScriptJsonValidator(
            "export interface Reading { values: (number | null)[][]; label: string; }", "Reading"
        );
        t.after(() => validator.close());
        const otherRealm: unknown = runInNewContext("new Number(Infinity)");
        const tagged: unknown = runInNewContext('Object.assign(new Number(Infinity), { [Symbol.toStringTag]: "Reading" })');
        for (const value of [
            Infinity, -Infinity, NaN, new Number(Infinity), new Number(-Infinity), new Number(NaN), otherRealm, tagged,
            Object.assign(new Number(1), { [Symbol.toPrimitive]: () => Infinity })
        ]) {
            const input = { values: [[1, value]], label: "ok" };
            const result = validator.validate(input);
            assert.ok(!result.success);
            assert.match(result.message, /finite/);
            assert.equal(result.data, input);
        }
        const input = { values: [[Number.MAX_VALUE, null, new Number(7)]], label: "1e400" };
        assert.deepEqual(validator.validate(input), success(input));
    });

    it("does not coerce ordinary objects with a Number prototype or tag", t => {
        const validator = createTypeScriptJsonValidator(
            "export interface Reading { value: { count: number }; }", "Reading"
        );
        t.after(() => validator.close());
        for (const value of [
            Object.setPrototypeOf({ count: 1 }, Number.prototype),
            { count: 2, [Symbol.toStringTag]: "Number" }
        ]) {
            const input = { value };
            assert.deepEqual(validator.validate(input), success(input));
        }
    });

    it("returns serialization failures with the original input for BigInt and cycles", t => {
        const validator = createTypeScriptJsonValidator(
            "export interface Example { value: number; }", "Example"
        );
        t.after(() => validator.close());
        const cycle: { value?: object } = {};
        cycle.value = cycle;
        for (const input of [cycle, { value: 4n }]) {
            const result = validator.validate(input);
            assert.ok(!result.success);
            assert.match(result.message, /circular|cyclic|bigint/i);
            assert.equal(result.data, input);
        }
    });

    it("rejects inputs with no JSON representation without catching unrelated exceptions", t => {
        const validator = createTypeScriptJsonValidator(
            "export interface Example { value: number; }", "Example"
        );
        t.after(() => validator.close());
        const input = { toJSON() { return undefined; } };
        const result = validator.validate(input);
        assert.ok(!result.success);
        assert.match(result.message, /serialize/);
        assert.equal(result.data, input);
        const failure = new Error("application error");
        assert.throws(() => validator.validate({ toJSON() { throw failure; } }), failure);
        validator.createModuleTextFromJson = () => { throw new TypeError("custom generator"); };
        assert.throws(() => validator.validate({ value: 4n }), /custom generator/);
    });

    it("retains the TypeScript validator's rejected object", () => {
        const validator = createTypeScriptJsonValidator<Example>(
            "export interface Example { value: number; }", "Example"
        );
        try {
            const input = { value: "invalid" };
            const result = validator.validate(input);
            assert.ok(!result.success);
            assert.equal(result.data, input);
            assert.ok(!("responseText" in result));
            assert.match(result.message, /not assignable/);
        }
        finally {
            validator.close();
        }
    });

    it("preserves module-conversion failure metadata", () => {
        const validator = createTypeScriptJsonValidator<Example>(
            "export interface Example { value: number; }", "Example"
        );
        const original = error("conversion failed", { data: null, responseText: "custom" });
        validator.createModuleTextFromJson = () => original;
        try {
            assert.deepEqual(validator.validate({ value: 1 }), original);
        }
        finally {
            validator.close();
        }
    });

    it("adds the input to message-only module-conversion failures", () => {
        const validator = createTypeScriptJsonValidator<Example>(
            "export interface Example { value: number; }", "Example"
        );
        validator.createModuleTextFromJson = () => error("conversion failed");
        try {
            const input = { value: 1 };
            const result = validator.validate(input);
            assert.ok(!result.success);
            assert.equal(result.data, input);
        }
        finally {
            validator.close();
        }
    });

    it("retains the Zod validator's rejected object", () => {
        const validator = createZodJsonValidator({ Example: z.object({ value: z.number() }) }, "Example");
        const input = { value: "invalid" };
        const result = validator.validate(input);
        assert.ok(!result.success);
        assert.equal(result.data, input);
    });

    for (const input of [
        { "@steps": "invalid" },
        { "@steps": [{ "@func": "valid", "@args": [{ "@ref": -1 }] }] }
    ]) {
        it("retains a rejected program during module conversion", () => {
            const result = createModuleTextFromProgram(input);
            assert.ok(!result.success);
            assert.equal(result.data, input);
        });
    }
});

describe("translation failure context", () => {
    it("preserves immediate successful results", async () => {
        const { translator, prompts } = translatorFor([success('{"value":42}')]);
        assert.deepEqual(await translator.translate("request"), success({ value: 42 }));
        assert.equal(prompts.length, 1);
    });

    it("returns rejected data and the original response without repair", async () => {
        const responseText = 'before {"value":"invalid"} after';
        const { translator, prompts } = translatorFor([success(responseText)]);
        translator.attemptRepair = false;
        const result = await translator.translate("request");
        assert.ok(!result.success);
        assert.deepEqual(result.data, { value: "invalid" });
        assert.equal(result.responseText, responseText);
        assert.equal(result.message, 'JSON validation failed: value must be a number\n{"value":"invalid"}');
        assert.equal(prompts.length, 1);
    });

    for (const data of [null, false, 0, "", undefined]) {
        it(`preserves a custom validator's ${String(data)} payload and metadata`, async () => {
            const original = { ...error("custom", { data, responseText: "" }), code: "CUSTOM" };
            const validator = { ...exampleValidator(), validate: () => original };
            const { translator } = translatorFor([success('{"value":1}')], validator);
            translator.attemptRepair = false;
            const result = await translator.translate("request");
            assert.deepEqual(result, { ...original, message: 'JSON validation failed: custom\n{"value":1}' });
            assert.equal(original.message, "custom");
        });
    }

    it("does not mutate message-only custom failures", async () => {
        const original = error("custom");
        const validator = { ...exampleValidator(), validate: () => original };
        const { translator } = translatorFor([success('{"value":1}')], validator);
        translator.attemptRepair = false;
        const result = await translator.translate("request");
        assert.ok(!result.success);
        assert.deepEqual(result.data, { value: 1 });
        assert.deepEqual(original, error("custom"));
    });

    it("preserves a custom validator's inherited failure fields", async () => {
        const validator = { ...exampleValidator(), validate: () => new GetterFailure() };
        const { translator } = translatorFor([success('{"value":1}')], validator);
        translator.attemptRepair = false;
        assert.deepEqual(await translator.translate("request"), {
            success: false, message: 'JSON validation failed: custom\n{"value":1}', data: null, responseText: ""
        });
    });

    it("retains the transformed instance rejected by additional validation", async () => {
        const validator = createZodJsonValidator({ Example: z.object({ value: z.coerce.number() }) }, "Example");
        const responseText = '{"value":"42"}';
        const { translator } = translatorFor([success(responseText)], validator);
        translator.attemptRepair = false;
        translator.validateInstance = () => error("instance rejected");
        const result = await translator.translate("request");
        assert.ok(!result.success);
        assert.deepEqual(result.data, { value: 42 });
        assert.equal(result.responseText, responseText);
    });

    it("distinguishes preprocessed data from the original response", async () => {
        const responseText = '{"value":"invalid","optional":null}';
        const { translator } = translatorFor([success(responseText)]);
        translator.attemptRepair = false;
        translator.stripNulls = true;
        const result = await translator.translate("request");
        assert.ok(!result.success);
        assert.deepEqual(result.data, { value: "invalid" });
        assert.equal(result.responseText, responseText);
    });

    for (const responseText of ["not JSON", 'before {"value":} after', ""]) {
        it("retains unparseable output without inventing data when repair is disabled", async () => {
            const { translator, prompts } = translatorFor([success(responseText)]);
            translator.attemptRepair = false;
            const result = await translator.translate("request");
            assert.ok(!result.success);
            assert.ok(!("data" in result));
            assert.equal(result.responseText, responseText);
            assert.equal(prompts.length, 1);
        });

        it("repairs unparseable output once without changing the schema-first request", async () => {
            const { translator, prompts } = translatorFor([success(responseText), success('{"value":7}')]);
            const result = await translator.translate("request");
            assert.deepEqual(result, success({ value: 7 }));
            assert.equal(prompts.length, 2);
            const [initial, repair] = prompts;
            assert.ok(Array.isArray(initial));
            assert.ok(Array.isArray(repair));
            assert.deepEqual(initial.map(section => section.role), ["system", "user"]);
            assert.equal(initial[1].content, "request");
            assert.deepEqual(repair.slice(0, initial.length), initial);
            assert.equal(repair[repair.length - 2].role, "assistant");
            assert.equal(repair[repair.length - 2].content, responseText);
            assert.equal(repair[repair.length - 1].role, "user");
            assert.match(String(repair[repair.length - 1].content), /Response is not JSON|JSON parse error|Unexpected|Expected/);
        });
    }

    it("propagates an initial model failure unchanged", async () => {
        const original = error("network failure");
        const { translator } = translatorFor([original]);
        assert.equal(await translator.translate("request"), original);
    });

    it("does not convert validator exceptions to failures", async () => {
        const validator = {
            ...exampleValidator(),
            validate: (): Result<Example> => { throw new Error("validator bug"); }
        };
        const { translator } = translatorFor([success('{"value":1}')], validator);
        await assert.rejects(translator.translate("request"), /validator bug/);
    });
});

describe("stripNulls array normalization", () => {
    for (const { groups, expected } of [
        { groups: [null, [null, 1]], expected: [[1]] },
        { groups: [[null, 1], null, [null, null]], expected: [[1], []] }
    ]) {
        it(`strips nulls from nested arrays ${JSON.stringify(groups)}`, async () => {
            const validator = createTypeScriptJsonValidator<{ groups: number[][] }>(
                "export interface Groups { groups: number[][]; }", "Groups"
            );
            try {
                const model: TypeChatLanguageModel = {
                    complete: async () => success(JSON.stringify({ groups }))
                };
                const translator = createJsonTranslator(model, validator);
                translator.stripNulls = true;
                translator.attemptRepair = false;
                const result = await translator.translate("request");
                assert.ok(result.success);
                assert.deepEqual(result.data, { groups: expected });
            }
            finally {
                validator.close();
            }
        });
    }

    it("strips nulls from flat arrays", async () => {
        const validator = createTypeScriptJsonValidator<{ items: number[] }>(
            "export interface Items { items: number[]; }", "Items"
        );
        try {
            const model: TypeChatLanguageModel = {
                complete: async () => success('{"items":[null,1,null,2]}')
            };
            const translator = createJsonTranslator(model, validator);
            translator.stripNulls = true;
            translator.attemptRepair = false;
            const result = await translator.translate("request");
            assert.ok(result.success);
            assert.deepEqual(result.data, { items: [1, 2] });
        }
        finally {
            validator.close();
        }
    });
});

describe("repair failure context", () => {
    it("repair: raw invalid reply as assistant, validator diagnostic as user", async () => {
        const first = 'original preface\n{"value":"invalid"}\noriginal suffix';
        const { translator, prompts } = translatorFor([success(first), success('{"value":42}')]);
        assert.deepEqual(await translator.translate("request"), success({ value: 42 }));
        assert.equal(prompts.length, 2);
        const [initial, repair] = prompts;
        assert.ok(Array.isArray(initial));
        assert.deepEqual(initial.map(section => section.role), ["system", "user"]);
        assert.equal(initial[1].content, "request");
        assert.doesNotMatch(String(initial[0].content), /original preface|value must be a number/);
        assert.deepEqual(repair, [...initial, { role: "assistant", content: first }, { role: "user", content:
            `The JSON object is invalid for the following reason:\n"""\nvalue must be a number\n"""\nThe following is a revised JSON object:\n`
        }]);
    });

    it("returns the latest rejected candidate after exactly one repair", async () => {
        const responseText = '{"value":"second"}';
        const { translator, prompts } = translatorFor([
            success('{"value":"first"}'), success(responseText)
        ]);
        const result = await translator.translate("request");
        assert.ok(!result.success);
        assert.deepEqual(result.data, { value: "second" });
        assert.equal(result.responseText, responseText);
        assert.equal(prompts.length, 2);
    });

    it("retains the previous candidate when the repair request fails", async () => {
        const responseText = '{"value":"invalid"}';
        const original = error("network failure");
        const { translator } = translatorFor([success(responseText), original]);
        const result = await translator.translate("request");
        assert.ok(!result.success);
        assert.equal(result.message, "network failure");
        assert.deepEqual(result.data, { value: "invalid" });
        assert.equal(result.responseText, responseText);
        assert.deepEqual(original, error("network failure"));
    });

    it("preserves context explicitly supplied by the model", async () => {
        const original = error("model failure", { data: null, responseText: "" });
        const { translator } = translatorFor([success('{"value":"invalid"}'), original]);
        assert.deepEqual(await translator.translate("request"), original);
    });

    it("preserves a model's inherited failure fields", async () => {
        const { translator } = translatorFor([success('{"value":"invalid"}'), new GetterFailure()]);
        assert.deepEqual(await translator.translate("request"), {
            success: false, message: "custom", data: null, responseText: ""
        });
    });

    it("does not leak failure context into another translation", async () => {
        const original = error("new request failed");
        const { translator } = translatorFor([
            success('{"value":"invalid"}'), error("repair failed"), original
        ]);
        await translator.translate("first");
        assert.equal(await translator.translate("second"), original);
    });

    for (const responseText of ["not JSON", '{"value":}']) {
        it("retains the previous candidate when the repair response cannot be parsed", async () => {
            const { translator, prompts } = translatorFor([
                success('{"value":"invalid"}'), success(responseText)
            ]);
            const result = await translator.translate("request");
            assert.ok(!result.success);
            assert.deepEqual(result.data, { value: "invalid" });
            assert.equal(result.responseText, responseText);
            assert.equal(prompts.length, 2);
        });
    }
});
