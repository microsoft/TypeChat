import assert from "node:assert/strict";
import { describe, it } from "node:test";

for (const [format, entry, validatorEntry] of [
    ["CommonJS", "../dist/index.js", "../dist/ts/index.js"],
    ["ESM", "../dist/esm/index.mjs", "../dist/esm/ts/index.mjs"]
]) {
    const { createJsonTranslator } = await import(entry);
    const { createTypeScriptJsonValidator } = await import(validatorEntry);

    describe(`numeric model output (${format})`, () => {
        numericOutputTests(createJsonTranslator, createTypeScriptJsonValidator);
    });
}

function numericOutputTests(createJsonTranslator, createTypeScriptJsonValidator) {
    function translatorFor(t, responses) {
        const validator = createTypeScriptJsonValidator(
            "export interface Output { value: number | null; nested?: (number | null)[][]; text?: string; }",
            "Output"
        );
        t.after(() => validator.close());
        const prompts = [];
        const model = {
            async complete(prompt) {
                prompts.push(structuredClone(prompt));
                assert.ok(responses.length, "Unexpected model call");
                return { success: true, data: responses.shift() };
            }
        };
        return { translator: createJsonTranslator(model, validator), prompts };
    }

    for (const responseText of [
        '{"value":1e400}',
        '{"value":-1e400}',
        '{"value":null,"nested":[[0,1e400]]}'
    ]) {
        it(`rejects overflowing JSON numbers without repair: ${responseText}`, async t => {
            const { translator, prompts } = translatorFor(t, [responseText]);
            translator.attemptRepair = false;
            const result = await translator.translate("Return a number");
            assert.equal(result.success, false);
            assert.match(result.message, /JSON number.*finite/);
            assert.equal(result.responseText, responseText);
            assert.equal(prompts.length, 1);
        });
    }

    it("repairs an overflowing number using the original response and a finite-number diagnostic", async t => {
        const responseText = '{"value":1e400}';
        const { translator, prompts } = translatorFor(t, [responseText, '{"value":42}']);
        assert.deepEqual(await translator.translate("Return a number"), {
            success: true, data: { value: 42 }
        });
        assert.equal(prompts.length, 2);
        assert.deepEqual(prompts[1].slice(-2, -1), [{ role: "assistant", content: responseText }]);
        assert.equal(prompts[1].at(-1).role, "user");
        assert.match(prompts[1].at(-1).content, /JSON number.*finite/);
    });

    it("stops after one overflowing repair response", async t => {
        const { translator, prompts } = translatorFor(t, ['{"value":1e400}', '{"value":-1e400}']);
        const result = await translator.translate("Return a number");
        assert.equal(result.success, false);
        assert.match(result.message, /JSON number.*finite/);
        assert.equal(result.responseText, '{"value":-1e400}');
        assert.equal(prompts.length, 2);
    });

    it("does not grant another repair when overflow follows a schema error", async t => {
        const { translator, prompts } = translatorFor(t, ['{"value":"invalid"}', '{"value":1e400}']);
        const result = await translator.translate("Return a number");
        assert.equal(result.success, false);
        assert.match(result.message, /JSON number.*finite/);
        assert.equal(result.responseText, '{"value":1e400}');
        assert.equal(prompts.length, 2);
    });

    it("rejects overflow before null stripping or instance validation", async t => {
        const { translator, prompts } = translatorFor(t, ['{"value":null,"nested":[[null,-1e400]]}']);
        translator.attemptRepair = false;
        translator.stripNulls = true;
        translator.validateInstance = () => assert.fail("Overflow must fail before instance validation");
        const result = await translator.translate("Return a number");
        assert.equal(result.success, false);
        assert.match(result.message, /JSON number.*finite/);
        assert.equal(prompts.length, 1);
    });

    it("preserves finite numbers, nulls, and strings that look like overflowing numbers", async t => {
        const { translator, prompts } = translatorFor(t, [
            '{"value":1.7976931348623157e308,"nested":[[-1.7976931348623157e308,null,0]],"text":"1e400"}'
        ]);
        assert.deepEqual(await translator.translate("Return a number"), {
            success: true,
            data: { value: Number.MAX_VALUE, nested: [[-Number.MAX_VALUE, null, 0]], text: "1e400" }
        });
        assert.equal(prompts.length, 1);
    });
}
