import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { createJsonTranslator, typeChatSchemaValidation } from "../dist/index.js";
import { createZodJsonValidator, getZodSchemaAsTypeScript } from "../dist/zod/index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Runs getZodSchemaAsTypeScript on a single named type and returns the result. */
function schemaOf<T extends z.ZodType>(name: string, type: T): string {
    return schemasOf({ [name]: type });
}

const generatedSchemas: string[] = [];

function schemasOf(schema: Record<string, z.ZodType>): string {
    const text = getZodSchemaAsTypeScript(schema);
    generatedSchemas.push(text);
    return text;
}

function assertSchemasCompile(schemas: readonly string[]): void {
    const directory = mkdtempSync(join(tmpdir(), "typechat-zod-schema-"));
    try {
        const files = schemas.map((schema, index) => {
            const fileName = `schema-${index}.ts`;
            writeFileSync(join(directory, fileName), `${schema}\nexport {};\n`);
            return fileName;
        });
        writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
            compilerOptions: {
                target: "es2021",
                lib: ["es2021"],
                module: "node16",
                strict: true,
                skipLibCheck: true,
                noEmit: true,
                types: []
            },
            files
        }));
        const compiler = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
        const result = spawnSync(process.execPath, [compiler, "-p", directory, "--pretty", "false"], {
            encoding: "utf8"
        });
        if (result.error) {
            throw result.error;
        }
        assert.equal(result.status, 0, `Generated schema text failed TypeScript compilation:\n${result.stdout}${result.stderr}`);
    }
    finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

// Compile outputs together rather than starting a compiler for every assertion.
after(() => {
    if (generatedSchemas.length) {
        assertSchemasCompile(generatedSchemas);
    }
});

// ---------------------------------------------------------------------------
// getZodSchemaAsTypeScript — primitive types
// ---------------------------------------------------------------------------

describe("getZodSchemaAsTypeScript", () => {

    describe("compiler-backed schema checks", () => {

        it("rejects invalid tuple syntax", () => {
            assert.throws(
                () => assertSchemasCompile(['type T = [string, "a" | "b"?];']),
                /error TS/
            );
        });

        it("rejects unresolved type references", () => {
            assert.throws(
                () => assertSchemasCompile(["type T = MissingType;"]),
                /Cannot find name 'MissingType'/
            );
        });

    });

    describe("primitive types emit the correct TypeScript keyword", () => {

        it("z.string() → string", () => {
            assert.match(schemaOf("T", z.string()), /type T = string;/);
        });

        it("z.number() → number", () => {
            assert.match(schemaOf("T", z.number()), /type T = number;/);
        });

        it("z.boolean() → boolean", () => {
            assert.match(schemaOf("T", z.boolean()), /type T = boolean;/);
        });

        it("z.date() → Date", () => {
            assert.match(schemaOf("T", z.date()), /type T = Date;/);
        });

        it("z.undefined() → undefined", () => {
            assert.match(schemaOf("T", z.undefined()), /type T = undefined;/);
        });

        it("z.null() → null", () => {
            assert.match(schemaOf("T", z.null()), /type T = null;/);
        });

        it("z.unknown() → unknown", () => {
            assert.match(schemaOf("T", z.unknown()), /type T = unknown;/);
        });

    });

    // -----------------------------------------------------------------------
    // Array
    // -----------------------------------------------------------------------

    describe("z.array()", () => {

        it("produces an array type", () => {
            assert.match(schemaOf("T", z.array(z.string())), /type T = string\[\];/);
        });

        it("produces a nested array type", () => {
            assert.match(schemaOf("T", z.array(z.array(z.number()))), /type T = number\[\]\[\];/);
        });

        it("parenthesizes a multi-value literal element type", () => {
            assert.match(schemaOf("T", z.array(z.literal(["a", "b"]))), /type T = \("a" \| "b"\)\[\];/);
        });

        it("parenthesizes an optional element type", () => {
            assert.match(schemaOf("T", z.array(z.string().optional())), /type T = \(string \| undefined\)\[\];/);
        });

        it("does not parenthesize a single-value literal element type", () => {
            assert.match(schemaOf("T", z.array(z.literal("a"))), /type T = "a"\[\];/);
        });

    });

    // -----------------------------------------------------------------------
    // Set & Map
    // -----------------------------------------------------------------------

    describe("z.set()", () => {

        it("produces globalThis.Set<T> representation for sets", () => {
            assert.match(schemaOf("T", z.set(z.string())), /type T = globalThis\.Set<string>;/);
        });

        it("supports union element type in a set", () => {
            assert.match(schemaOf("T", z.set(z.union([z.string(), z.number()]))), /type T = globalThis\.Set<string \| number>;/);
        });

        it("qualifies Set to avoid collision when the schema itself is named Set", () => {
            const out = schemaOf("Set", z.set(z.string()));
            assert.match(out, /type Set = globalThis\.Set<string>;/);
        });

        it("escapes non-identifier property names in object element types", () => {
            const out = schemaOf("T", z.set(z.object({
                "part-number": z.string(),
                "is-active": z.boolean().optional(),
                valid_ident: z.number(),
            })));
            assert.match(out, /"part-number": string;/);
            assert.match(out, /"is-active"\?: boolean;/);
            assert.match(out, /valid_ident: number;/);
            assertSchemasCompile([out]);
        });

        it("throws when generating schema for an unnamed recursive object in a set", () => {
            interface RecursiveNode {
                name: string;
                children?: Set<RecursiveNode>;
            }
            const RecursiveNode: z.ZodType<RecursiveNode> = z.object({
                name: z.string(),
                get children() {
                    return z.set(RecursiveNode).optional();
                },
            });
            assert.throws(
                () => getZodSchemaAsTypeScript({ Nodes: z.set(RecursiveNode) }),
                /Recursive type reference detected in schema\. Register the recursive type by name in the schema object to allow named type reference emission\./
            );
        });

        it("emits named recursive reference when the recursive object is registered by name", () => {
            interface RecursiveNode {
                name: string;
                children?: Set<RecursiveNode>;
            }
            const RecursiveNode: z.ZodType<RecursiveNode> = z.object({
                name: z.string(),
                get children() {
                    return z.set(RecursiveNode).optional();
                },
            });
            const out = schemasOf({
                RecursiveNode,
                Nodes: z.set(RecursiveNode),
            });
            assert.match(out, /interface RecursiveNode \{/);
            assert.match(out, /children\?: globalThis\.Set<RecursiveNode>;/);
            assert.match(out, /type Nodes = globalThis\.Set<RecursiveNode>;/);
            assertSchemasCompile([out]);
        });

    });

    describe("z.map()", () => {

        it("produces globalThis.Map<K, V> representation for maps", () => {
            assert.match(schemaOf("T", z.map(z.string(), z.number())), /type T = globalThis\.Map<string, number>;/);
        });

        it("supports union key and value types in maps", () => {
            assert.match(schemaOf("T", z.map(z.union([z.string(), z.number()]), z.boolean())), /type T = globalThis\.Map<string \| number, boolean>;/);
        });

        it("qualifies Map to avoid collision when the schema itself is named Map", () => {
            const out = schemaOf("Map", z.map(z.string(), z.number()));
            assert.match(out, /type Map = globalThis\.Map<string, number>;/);
        });

        it("escapes non-identifier property names in map value object types", () => {
            const out = schemaOf("T", z.map(z.string(), z.object({
                "part-number": z.string(),
                "is-active": z.boolean().optional(),
                valid_ident: z.number(),
            })));
            assert.match(out, /"part-number": string;/);
            assert.match(out, /"is-active"\?: boolean;/);
            assert.match(out, /valid_ident: number;/);
            assertSchemasCompile([out]);
        });

        it("throws when generating schema for an unnamed recursive object in a map", () => {
            interface RecursiveMapNode {
                name: string;
                children?: Map<string, RecursiveMapNode>;
            }
            const RecursiveMapNode: z.ZodType<RecursiveMapNode> = z.object({
                name: z.string(),
                get children() {
                    return z.map(z.string(), RecursiveMapNode).optional();
                },
            });
            assert.throws(
                () => getZodSchemaAsTypeScript({ Nodes: z.map(z.string(), RecursiveMapNode) }),
                /Recursive type reference detected in schema\. Register the recursive type by name in the schema object to allow named type reference emission\./
            );
        });

        it("emits named recursive reference when the recursive object in a map is registered by name", () => {
            interface RecursiveMapNode {
                name: string;
                children?: Map<string, RecursiveMapNode>;
            }
            const RecursiveMapNode: z.ZodType<RecursiveMapNode> = z.object({
                name: z.string(),
                get children() {
                    return z.map(z.string(), RecursiveMapNode).optional();
                },
            });
            const out = schemasOf({
                RecursiveMapNode,
                Nodes: z.map(z.string(), RecursiveMapNode),
            });
            assert.match(out, /interface RecursiveMapNode \{/);
            assert.match(out, /children\?: globalThis\.Map<string, RecursiveMapNode>;/);
            assert.match(out, /type Nodes = globalThis\.Map<string, RecursiveMapNode>;/);
            assertSchemasCompile([out]);
        });

    });

    // -----------------------------------------------------------------------
    // Object — emitted as interface
    // -----------------------------------------------------------------------

    describe("z.object()", () => {

        it("emits an interface (not a type alias) for object types", () => {
            const out = schemaOf("Point", z.object({ x: z.number(), y: z.number() }));
            assert.match(out, /^interface Point \{/m);
        });

        it("includes required properties", () => {
            const out = schemaOf("Point", z.object({ x: z.number(), y: z.number() }));
            assert.match(out, /x: number;/);
            assert.match(out, /y: number;/);
        });

        it("marks optional properties with ? and elides the undefined union", () => {
            const out = schemaOf("T", z.object({ a: z.string(), b: z.string().optional() }));
            assert.match(out, /a: string;/);
            assert.match(out, /b\?: string;/);
            // The optional field should not be emitted as "b: string | undefined"
            assert.doesNotMatch(out, /b: string \| undefined/);
        });

        it("preserves omittable inputs through readonly, default and transform wrappers", () => {
            let calls = 0;
            const Label = z.object({ text: z.string() });
            const Output = z.object({
                id: z.string().readonly(),
                label: Label.optional().readonly(),
                count: z.number().default(() => { calls++; return 1; }).describe("Items to send"),
                note: z.string().optional().transform(value => { calls++; return value ?? "missing"; }),
                size: z.string().transform(value => value.length),
            });
            const out = getZodSchemaAsTypeScript({ Label, Output });
            assert.equal(calls, 0, "schema emission must not evaluate defaults or transforms");
            assert.match(out, /label\?: Readonly<Label/);
            assert.match(out, /\/\/ Items to send\s+count\?: number;/);
            const input = { id: "example", size: "abc" };
            assert.deepEqual(Output.parse(input), { ...input, size: 3, count: 1, note: "missing" });
            assert.ok(!Output.safeParse({ ...input, count: true }).success);
            assert.ok(!Output.safeParse({ id: "example" }).success);
            generatedSchemas.push(`${out}
                const minimal: Output = { id: "example", size: "abc" };
                const full: Output = { ...minimal, label: { text: "yes" }, count: 2, note: "ok" };
                // @ts-expect-error defaulted inputs still have a type
                const invalid: Output = { ...minimal, count: true };
                // @ts-expect-error a required transform input cannot be omitted
                const missing: Output = { id: "example" };
                // @ts-expect-error readonly does not imply optional
                const missingId: Output = { size: "abc" };
            `);
        });

        it("keeps named references and defaulted input precedence without evaluating the output side", () => {
            const Choice = z.union([z.string(), z.number()]).default("fallback");
            const Fields = z.object({
                choice: Choice.readonly().transform(String),
                other: z.string().transform(value => value || undefined).pipe(z.string().default("fallback")),
                values: z.array(z.literal(["a", "b"]).default("a")),
            });
            const out = schemasOf({ Choice, Fields });
            assert.match(out, /choice\?: Readonly<Choice>;/);
            assert.match(out, /other: string;/);
            assert.match(out, /values: \("a" \| "b"\)\[\];/);
            assert.ok(Fields.safeParse({ other: "required", values: [] }).success);
            assert.ok(!Fields.safeParse({ values: [] }).success);
        });

        it("adds inline comment from .describe() on a field", () => {
            const out = schemaOf("T", z.object({
                x: z.number().describe("x coordinate"),
            }));
            assert.match(out, /x: number; \/\/ x coordinate/);
        });

        it("puts a multi-line field description in comments above the field", () => {
            const out = schemaOf("T", z.object({
                x: z.number().describe("x coordinate\nin pixels"),
            }));
            assert.match(out, /\/\/ x coordinate\n\s*\/\/ in pixels\n\s*x: number;\n/);
            assertSchemasCompile([out]);
        });

        for (const [name, separator] of [["CRLF", "\r\n"], ["CR", "\r"], ["LS", "\u2028"], ["PS", "\u2029"]]) {
            it(`keeps every line of a description commented when split by ${name}`, () => {
                const out = schemaOf("T", z.object({
                    x: z.number().describe(`x coordinate${separator}unit: string;`),
                    y: z.number().optional().describe(`y coordinate${separator}scale: number;`),
                }));
                assert.doesNotMatch(out, /[\r\u2028\u2029]/);
                assert.match(out, /\/\/ x coordinate\n\s*\/\/ unit: string;\n\s*x: number;\n/);
                assert.match(out, /\/\/ y coordinate\n\s*\/\/ scale: number;\n\s*y\?: number;\n/);
                assertSchemasCompile([out]);
            });
        }

        it("escapes non-identifier property names in interfaces", () => {
            const out = schemaOf("InventoryItem", z.object({
                "part-number": z.string(),
                "special-case?": z.boolean().optional(),
                validName: z.number(),
            }));
            assert.match(out, /"part-number": string;/);
            assert.match(out, /"special-case\?"\?: boolean;/);
            assert.match(out, /validName: number;/);
            assertSchemasCompile([out]);
        });

        it("does NOT add comment to field comment if the optional wrapper has a description", () => {
            // The description on the optional wrapper should appear before the field, not inline on it
            const out = schemaOf("T", z.object({
                size: z.string().optional().describe("The default is 'grande'"),
            }));
            assert.match(out, /\/\/ The default is 'grande'\s*\r?\n\s*size\?: string;/);
            assert.doesNotMatch(out, /size\?: string; \/\/ The default is 'grande'/);
        });

    });

    // -----------------------------------------------------------------------
    // Union and discriminated union
    // -----------------------------------------------------------------------

    describe("z.union()", () => {

        it("emits a union type", () => {
            assert.match(schemaOf("T", z.union([z.string(), z.number()])), /type T = string \| number;/);
        });

        it("handles a three-way union", () => {
            const out = schemaOf("T", z.union([z.string(), z.number(), z.boolean()]));
            assert.match(out, /string \| number \| boolean/);
        });

        it("does not parenthesize optional or multi-value literal members", () => {
            const out = schemaOf("T", z.union([z.string().optional(), z.literal(["a", "b"])]));
            assert.match(out, /type T = string \| undefined \| "a" \| "b";/);
        });

    });

    describe("z.discriminatedUnion()", () => {

        it("emits the options as a union", () => {
            const Cat = z.object({ kind: z.literal("cat") });
            const Dog = z.object({ kind: z.literal("dog") });
            const Pet = z.discriminatedUnion("kind", [Cat, Dog]);
            const out = schemaOf("Pet", Pet);
            // Both variants should appear in the output
            assert.match(out, /kind: "cat"/);
            assert.match(out, /kind: "dog"/);
        });

    });

    // -----------------------------------------------------------------------
    // Intersection
    // -----------------------------------------------------------------------

    describe("z.intersection()", () => {

        it("emits an intersection type using &", () => {
            const A = z.object({ a: z.string() });
            const B = z.object({ b: z.number() });
            const out = schemaOf("T", z.intersection(A, B));
            assert.match(out, /\{[^}]*a: string[^}]*\} & \{[^}]*b: number[^}]*\}/s);
        });

        it("parenthesizes optional and multi-value literal operands", () => {
            const out = schemaOf("T", z.intersection(z.string().optional(), z.literal(["a", "b"])));
            assert.match(out, /type T = \(string \| undefined\) & \("a" \| "b"\);/);
        });

    });

    // -----------------------------------------------------------------------
    // Tuple
    // -----------------------------------------------------------------------

    describe("z.tuple()", () => {

        it("emits a simple tuple type", () => {
            assert.match(schemaOf("T", z.tuple([z.string(), z.number()])), /type T = \[string, number\];/);
        });

        it("emits a single-element tuple", () => {
            assert.match(schemaOf("T", z.tuple([z.boolean()])), /type T = \[boolean\];/);
        });

        it("emits a tuple with a rest element", () => {
            const out = schemaOf("T", z.tuple([z.string()]).rest(z.number()));
            assert.match(out, /\[string, \.\.\.number\[\]\]/);
        });

        it("emits a tuple with an optional element", () => {
            const out = schemaOf("T", z.tuple([z.string(), z.number().optional()]));
            assert.match(out, /\[string, number\?\]/);
        });

        it("parenthesizes an optional rest element type", () => {
            const out = schemaOf("T", z.tuple([z.string()]).rest(z.number().optional()));
            assert.match(out, /\[string, \.\.\.\(number \| undefined\)\[\]\]/);
        });

        it("parenthesizes a multi-value literal rest element type", () => {
            const out = schemaOf("T", z.tuple([z.string()]).rest(z.literal(["a", "b"])));
            assert.match(out, /\[string, \.\.\.\("a" \| "b"\)\[\]\]/);
        });

        it("parenthesizes a multi-value literal optional element", () => {
            const out = schemaOf("T", z.tuple([z.string(), z.literal(["a", "b"]).optional()]));
            assert.match(out, /\[string, \("a" \| "b"\)\?\]/);
        });

    });

    // -----------------------------------------------------------------------
    // Record
    // -----------------------------------------------------------------------

    describe("z.record()", () => {

        it("emits Record<K, V>", () => {
            assert.match(schemaOf("T", z.record(z.string(), z.number())), /type T = Record<string, number>;/);
        });

        it("accepts an optional empty name alongside numeric inputs for unconstrained coerced keys", () => {
            const Coerced = z.record(z.coerce.number(), z.number());
            const Plain = z.record(z.number(), z.number());
            const Positive = z.record(z.coerce.number().positive(), z.number());
            assert.deepEqual(Coerced.parse({ "": 7 }), { 0: 7 });
            for (const name of ["2", "01", "1e2"]) {
                assert.deepEqual(Coerced.parse({ [name]: 7 }), { [Number(name)]: 7 });
            }
            assert.ok(Coerced.safeParse({}).success);
            assert.ok(!Coerced.safeParse({ nope: 7 }).success);
            assert.ok(!Coerced.safeParse({ "": "seven" }).success);
            assert.ok(!Plain.safeParse({ "": 7 }).success);
            assert.ok(!Positive.safeParse({ "": 7 }).success);
            generatedSchemas.push(getZodSchemaAsTypeScript({ Coerced, Plain, Positive }) + `
                const empty: Coerced = { "": 7 }, none: Coerced = {};
                const numeric: Coerced = { "2": 7, "01": 7, "1e2": 7 };
                const numericValue: number = numeric[2];
                // @ts-expect-error Arbitrary nonnumeric keys are not allowed.
                const badKey: Coerced = { nope: 7 };
                // @ts-expect-error The empty key still checks the value type.
                const badValue: Coerced = { "": "seven" };
                // @ts-expect-error The empty key may be absent.
                const required: number = none[""];
                // @ts-expect-error A plain numeric key rejects the empty name.
                const plain: Plain = { "": 7 };
                // @ts-expect-error Numeric coercion with a positive check rejects zero.
                const positive: Positive = { "": 7 };
            `);
        });

        it("preserves empty numeric input keys through readonly and default wrappers", () => {
            const key = z.coerce.number();
            const ReadonlyKey = z.record(key.readonly(), z.number());
            const DefaultKey = z.record(key.default(() => { throw new Error("unexpected default"); }), z.number());
            const Nested = z.record(key.default(0).readonly(), z.number());
            const Plain = z.record(z.number().readonly(), z.number());
            const Positive = z.record(key.positive().default(1), z.number());
            for (const schema of [ReadonlyKey, DefaultKey, Nested]) {
                for (const name of ["", "2", "01", "1e2"]) {
                    assert.deepEqual(schema.parse({ [name]: 7 }), { [Number(name)]: 7 });
                }
                assert.ok(schema.safeParse({}).success);
                assert.ok(!schema.safeParse({ nope: 7 }).success);
                assert.ok(!schema.safeParse({ "": "seven" }).success);
            }
            assert.ok(!Plain.safeParse({ "": 7 }).success);
            assert.ok(!Positive.safeParse({ "": 7 }).success);
            generatedSchemas.push(getZodSchemaAsTypeScript({ ReadonlyKey, DefaultKey, Nested, Plain, Positive }) + `
                const readonlyKeys: ReadonlyKey = { "": 7, "2": 7, "01": 7, "1e2": 7 };
                const defaultKeys: DefaultKey = readonlyKeys;
                const nested: Nested = { "": 7 };
                const none: ReadonlyKey & DefaultKey = {};
                const numeric: number = defaultKeys[2];
                const empty: DefaultKey = { "": 7 };
                // @ts-expect-error Reject nonnumeric names.
                const invalid: ReadonlyKey | DefaultKey = { nope: 7 };
                // @ts-expect-error The empty key still requires a number.
                const wrong: ReadonlyKey | DefaultKey = { "": "seven" };
                // @ts-expect-error Plain numbers do not coerce empty strings.
                const plain: Plain = { "": 7 };
                // @ts-expect-error Zero is not positive.
                const positive: Positive = { "": 7 };
            `);
        });

        it("prints nested coerced record values once and avoids helper-name collisions", () => {
            const Nested = z.array(z.record(z.coerce.number(), z.record(z.coerce.number(), z.object({
                uniqueLeaf: z.number(),
            }))));
            const out = getZodSchemaAsTypeScript({
                Nested, TypeChatCoercedNumberRecord: z.boolean(), TypeChatCoercedNumberRecord2: z.string(),
            });
            assert.equal(out.match(/uniqueLeaf/g)?.length, 1);
            generatedSchemas.push(out + `
                const nested: Nested = [{ "": { "": { uniqueLeaf: 7 }, "1e2": { uniqueLeaf: 8 } } }];
                const leaf: number = nested[0][""]![100].uniqueLeaf;
                const existing: TypeChatCoercedNumberRecord = true;
                const suffixed: TypeChatCoercedNumberRecord2 = "unchanged";
            `);
        });

        it("does not revisit every path through a shared named key schema", () => {
            let reads = 0;
            let key: z.ZodType<string> = new Proxy(z.string(), {
                get(target, property, receiver) {
                    if (property === "_zod") reads++;
                    return Reflect.get(target, property, receiver);
                }
            });
            const schemas: Record<string, z.ZodType> = { Key0: key };
            for (let i = 1; i <= 12; i++) {
                key = z.union([key, key]);
                schemas[`Key${i}`] = key;
            }
            schemas.T = z.record(key, z.number());
            reads = 0;
            assert.match(schemasOf(schemas), /type T = Record<Key12, number>;/);
            assert.ok(reads < 100, `Visited the shared leaf ${reads} times for 12 unions`);
        });

        it("references a growing named union without materializing its lazy key set", () => {
            let key: z.ZodType<string> = z.literal("k0");
            const schemas: Record<string, z.ZodType> = { Key0: key };
            for (let i = 1; i <= 128; i++) {
                key = z.union([key, z.literal(`k${i}`)]);
                schemas[`Key${i}`] = key;
            }
            schemas.T = z.record(key, z.number());
            Object.defineProperty(key._zod, "values", {
                get() { throw new Error("Enumerated all prefixes of the key union"); },
            });
            assert.match(schemasOf(schemas), /type T = Record<Key128, number>;/);
        });

        it("emits shared coerced union terms once even when the original aliases cannot be used", () => {
            let a: z.ZodType<string> = z.coerce.number().transform(String);
            let b: z.ZodType<string> = z.literal("other");
            const schema: Record<string, z.ZodType> = { A: a, B: b };
            for (let i = 0; i < 16; i++) {
                const next = z.union([a, b]);
                schema[`Key${i}`] = next;
                b = a;
                a = next;
            }
            const out = schemasOf({ ...schema, T: z.record(a, z.number()) });
            assert.ok(out.length < 2000, `Repeated key references expanded to ${out.length} characters`);
        });

        it("shares projected keys across named and anonymous unions and intersections", () => {
            let key: z.ZodType<number> = z.coerce.number();
            const schema: Record<string, z.ZodType> = { Key0: key, Key1InputKey: z.boolean() };
            for (let i = 1; i <= 10; i++) {
                key = z.union([key.and(z.number()), key.and(z.literal(1))]);
                schema[`Key${i}`] = key;
            }
            const T = z.record(key, z.string());
            for (const out of [schemasOf({ ...schema, T }), schemasOf({ T }), schemasOf({ RecordInputKey: z.string(), T })]) {
                assert.ok(out.length < 3000, `Mixed operators expanded to ${out.length} characters`);
            }
        });

        it("keeps finite partial keys optional but enforces exhaustive records", () => {
            const key = z.literal(["a", "b"]).nullable().transform(k => k ?? "a");
            const T = z.partialRecord(key, z.number());
            const Full = z.record(key, z.number());
            assert.ok(T.safeParse({ a: 1 }).success);
            assert.ok(!Full.safeParse({ a: 1 }).success);
            const out = getZodSchemaAsTypeScript({ T, Full, Partial: z.string() });
            generatedSchemas.push(`${out}
                const partial: T = { a: 1 };
                const full: Full = { a: 1, b: 2 };
                // @ts-expect-error A partial record still restricts key names.
                const extra: T = { c: 1 };
                // @ts-expect-error A regular record requires both keys.
                const missing: Full = { a: 1 };
            `);
        });

        it("keeps value checks when a non-key type accepts strings by coercion", () => {
            const Key = z.coerce.boolean().transform(String);
            const T = z.record(Key, z.number());
            assert.ok(T.safeParse({ a: 1 }).success);
            assert.ok(!T.safeParse({ a: "bad" }).success);
            const out = getZodSchemaAsTypeScript({ Key, T });
            generatedSchemas.push(`${out}
                const valid: T = { a: 1 };
                // @ts-expect-error Coercing a key does not change the value type.
                const invalid: T = { a: "bad" };
            `);
        });

        it("intersects key inputs before coercion without running user transforms", () => {
            let calls = 0;
            const flag = z.coerce.boolean().transform(() => { calls++; return "a"; });
            const A = z.record(z.intersection(flag, z.literal("a").nullable()), z.number());
            const B = z.record(z.intersection(z.coerce.number().transform(String), z.literal("1").nullable()), z.number());
            const out = getZodSchemaAsTypeScript({ A, B });
            assert.equal(calls, 0);
            assert.ok(A.safeParse({ a: 1 }).success);
            assert.ok(!A.safeParse({ a: "bad" }).success);
            assert.ok(!A.safeParse({ b: 1 }).success);
            assert.ok(B.safeParse({ "1": 2 }).success);
            generatedSchemas.push(`${out}
                const a: A = { a: 1 };
                const b: B = { "1": 2 };
                // @ts-expect-error Intersecting a coercion with a literal must not lose the value type.
                const bad: A = { a: "bad" };
                // @ts-expect-error Only the literal "a" survives the intersection.
                const extra: A = { b: 1 };
            `);
        });

        it("preserves numeric key fallback through intersections, without admitting enum reverse names", () => {
            enum Status { Active }
            const K = z.enum(Status);
            const A = z.record(z.unknown().and(z.number()), z.number());
            const B = z.record(z.coerce.string().and(z.number().pipe(z.coerce.string())), z.number());
            const C = z.record(K.and(z.number()), z.number());
            assert.ok(A.safeParse({ "1": 7 }).success);
            assert.ok(B.safeParse({ "1": 7 }).success);
            assert.ok(C.safeParse({ 0: 7 }).success);
            assert.ok(!C.safeParse({ Active: 7 }).success);
            const out = getZodSchemaAsTypeScript({ K, A, B, C });
            generatedSchemas.push(`${out}
                const a: A = { "1": 7 };
                const b: B = { "1": 7 };
                const c: C = { 0: 7 };
                // @ts-expect-error The reverse mapping is not an input key.
                const extra: C = { Active: 7 };
            `);
        });

        it("uses the value's undefined input, not object-property optionality, for missing record keys", () => {
            const key = z.enum(["a"]);
            const Required = z.record(key, z.string().exactOptional());
            const Union = z.record(key, z.union([z.string(), z.undefined()]));
            const Literal = z.record(key, z.literal(["yes", undefined]));
            assert.ok(!Required.safeParse({}).success);
            assert.ok(Union.safeParse({}).success);
            assert.ok(Literal.safeParse({}).success);
            const out = getZodSchemaAsTypeScript({ Required, Union, Literal });
            generatedSchemas.push(`${out}
                // @ts-expect-error Zod passes undefined for a missing enumerated key.
                const missing: Required = {};
                const union: Union = {};
                const literal: Literal = {};
            `);
        });

        it("keeps enumerated keys required when checks can reject a coerced missing value", () => {
            const key = z.enum(["a"]);
            let checks = 0;
            const Text = z.record(key, z.coerce.string().min(10));
            const Flag = z.record(key, z.coerce.boolean().refine(value => { checks++; return value; }));
            const Plain = z.record(key, z.coerce.string());
            const out = getZodSchemaAsTypeScript({ Text, Flag, Plain });
            assert.equal(checks, 0);
            assert.match(out, /type Text = Record<"a", string>;/);
            assert.ok(!Text.safeParse({}).success);
            assert.ok(Text.safeParse({ a: "abcdefghij" }).success);
            assert.ok(!Flag.safeParse({}).success);
            assert.ok(Plain.safeParse({}).success);
            generatedSchemas.push(`${out}
                // @ts-expect-error "undefined" is only nine characters.
                const missingText: Text = {};
                // @ts-expect-error The refinement rejects false.
                const missingFlag: Flag = {};
                const valid: Text = { a: "abcdefghij" };
                const omitted: Plain = {};
            `);
        });

        it("checks a missing enumerated value through pipes and exclusive unions", () => {
            const key = z.enum(["a"]);
            const Pipe = z.record(key, z.literal(["1", undefined]).pipe(z.coerce.number()));
            const Xor = z.record(key, z.xor([z.literal(["yes", undefined]), z.literal(["no", undefined])]));
            const Defaulted = z.record(key, z.string().default("abc").pipe(z.string()));
            assert.ok(!Pipe.safeParse({}).success);
            assert.ok(!Xor.safeParse({}).success);
            assert.ok(Defaulted.safeParse({}).success);
            const out = getZodSchemaAsTypeScript({ Pipe, Xor, Defaulted });
            generatedSchemas.push(`${out}
                // @ts-expect-error The second stage rejects undefined.
                const missing: Pipe = {};
                // @ts-expect-error Both exclusive alternatives accept undefined.
                const ambiguous: Xor = {};
                const valid: Defaulted = {};
            `);
        });

        it("does not skip a possible first union match before a pipe", () => {
            const key = z.enum(["a"]);
            const text = z.coerce.string().min(1);
            const short = z.string().max(5).optional();
            const union = z.union([text, z.undefined()]);
            const First = z.record(key, union.pipe(short));
            const Reversed = z.record(key, z.union([z.undefined(), text]).pipe(short));
            const Unpiped = z.record(key, union);
            assert.ok(!First.safeParse({}).success);
            assert.ok(Reversed.safeParse({}).success);
            assert.ok(Unpiped.safeParse({}).success);
            const out = getZodSchemaAsTypeScript({ First, Reversed, Unpiped });
            assert.match(out, /type First = Record<"a", string \| undefined>;/);
            generatedSchemas.push(`${out}
                // @ts-expect-error The first branch returns "undefined", which is too long.
                const missing: First = {};
                const valid: First = { a: "ok" };
                const reversed: Reversed = {};
                const fallback: Unpiped = {};
            `);
        });

        it("requires exactly one proven match for an omitted exclusive-union value", () => {
            const key = z.enum(["a"]);
            const text = z.coerce.string().min(1);
            const First = z.record(key, z.xor([text, z.undefined()]));
            const Last = z.record(key, z.xor([z.undefined(), text]));
            const Unique = z.record(key, z.xor([z.string(), z.undefined()]));
            let calls = 0;
            const Lazy = z.record(key, z.xor([z.lazy(() => { calls++; return z.undefined(); }), z.undefined()]));
            const out = getZodSchemaAsTypeScript({ First, Last, Unique, Lazy });
            assert.equal(calls, 0);
            assert.ok(!First.safeParse({}).success);
            assert.ok(!Last.safeParse({}).success);
            assert.ok(Unique.safeParse({}).success);
            assert.ok(!Lazy.safeParse({}).success);
            assert.match(out, /type First = Record<"a", string \| undefined>;/);
            generatedSchemas.push(`${out}
                // @ts-expect-error Both branches accept undefined.
                const first: First = {};
                // @ts-expect-error Reordering the branches does not remove the second match.
                const last: Last = {};
                // @ts-expect-error A lazy branch cannot be ruled out without running it.
                const lazy: Lazy = {};
                const unique: Unique = {};
            `);
        });

        it("inspects missing record values without invoking lazy schemas or default factories", () => {
            let calls = 0;
            const key = z.enum(["a"]);
            const Lazy = z.record(key, z.lazy(() => { calls++; return z.string(); }).optional());
            const Defaulted = z.record(key, z.string().default(() => { calls++; return "a"; }));
            schemasOf({ Lazy, Defaulted });
            assert.equal(calls, 0);
        });

        it("does not assume a prefault or the output of a pipe passes later checks", () => {
            const key = z.enum(["a"]);
            const Prefault = z.record(key, z.string().min(2).prefault("x"));
            const Coerced = z.record(key, z.coerce.string().pipe(z.literal("present")));
            const Defaulted = z.record(key, z.string().default("absent").pipe(z.literal("present")));
            const Plain = z.record(key, z.string().prefault("x"));
            for (const type of [Prefault, Coerced, Defaulted]) assert.ok(!type.safeParse({}).success);
            assert.ok(Plain.safeParse({}).success);
            const out = getZodSchemaAsTypeScript({ Prefault, Coerced, Defaulted, Plain });
            generatedSchemas.push(`${out}
                // @ts-expect-error The inner check rejects the prefault.
                const a: Prefault = {};
                // @ts-expect-error The coerced string fails the literal check.
                const b: Coerced = {};
                // @ts-expect-error The default fails the literal check.
                const c: Defaulted = {};
                const d: Plain = {};
            `);
        });

        it("emits the keys of a z.partialRecord() with enum keys", () => {
            // Zod 4.4 clears `_zod.values` on the key schema of a partial record.
            const T = z.partialRecord(z.enum(["A", "B"]), z.number());
            assert.match(schemaOf("T", T), /type T = globalThis\.Partial<Record<"A" \| "B", number>>;/);
            assert.match(schemaOf("Key", T.keyType), /type Key = "A" \| "B";/);
        });

    });

    // -----------------------------------------------------------------------
    // Literal
    // -----------------------------------------------------------------------

    describe("z.literal()", () => {

        it("emits a string literal", () => {
            assert.match(schemaOf("T", z.literal("hello")), /type T = "hello";/);
        });

        it("emits a numeric literal", () => {
            assert.match(schemaOf("T", z.literal(42)), /type T = 42;/);
        });

        it("emits a boolean literal (true)", () => {
            assert.match(schemaOf("T", z.literal(true)), /type T = true;/);
        });

        it("emits a boolean literal (false)", () => {
            assert.match(schemaOf("T", z.literal(false)), /type T = false;/);
        });

        it("emits a union for multi-value literal (array form) — new Zod v4 overload", () => {
            // z.literal() in Zod v4 accepts an array (ReadonlyArray<Literal>) as a first-class overload
            const out = schemaOf("T", z.literal(["active", "inactive", "pending"]));
            assert.match(out, /type T = "active" \| "inactive" \| "pending";/);
        });

        it("emits 'null' for null literal", () => {
            // null is a valid Literal in Zod v4 (util.Literal = string | number | boolean | bigint | null | undefined)
            const NullLiteral = z.literal(null);
            assert.match(schemaOf("T", NullLiteral), /null/);
        });

    });

    // -----------------------------------------------------------------------
    // Enum
    // -----------------------------------------------------------------------

    describe("z.enum()", () => {

        it("emits a union of string literals", () => {
            const out = schemaOf("T", z.enum(["foo", "bar", "baz"]));
            assert.match(out, /type T = "foo" \| "bar" \| "baz";/);
        });

        it("emits only the values of a native enum with numeric members", () => {
            enum Status { Active, Inactive, Unknown = "unknown" }
            const T = z.enum(Status);
            const out = schemaOf("T", T);
            assert.match(out, /type T = 0 \| 1 \| "unknown";/);
            assert.ok(T.safeParse(Status.Active).success);
            assert.ok(!T.safeParse("Active").success);
        });

        it("emits never for an enum that accepts no value", () => {
            // Zod reads these entries as the reverse mappings of a numeric enum.
            const T = z.enum({ 0: 0, 1: 1 } as const);
            assert.ok(!T.safeParse(0).success);
            assert.ok(!T.safeParse("0").success);
            assert.match(schemaOf("T", T), /type T = never;/);
        });

    });

    // -----------------------------------------------------------------------
    // Optional (standalone)
    // -----------------------------------------------------------------------

    describe("z.optional()", () => {

        it("emits T | undefined for a standalone optional", () => {
            const out = schemaOf("T", z.optional(z.string()));
            assert.match(out, /type T = string \| undefined;/);
        });

    });

    // -----------------------------------------------------------------------
    // Nullable
    // -----------------------------------------------------------------------

    describe("z.nullable()", () => {

        it("emits T | null for a nullable property", () => {
            const out = schemaOf("T", z.object({ name: z.string().nullable() }));
            assert.match(out, /name: string \| null;/);
        });

        it("parenthesizes a nullable element type", () => {
            assert.match(schemaOf("T", z.array(z.number().nullable())), /type T = \(number \| null\)\[\];/);
        });

        it("leaves null out of a nullable record key", () => {
            const key = z.string().nullable().transform(key => key ?? "unknown");
            assert.match(schemaOf("T", z.record(key, z.number().nullable())), /type T = Record<string, number \| null>;/);
        });

        it("leaves null out of a named record key", () => {
            const Key = z.string().nullable().transform(key => key ?? "unknown");
            const output = schemasOf({ Key, T: z.record(Key, z.number()) });
            assert.match(output, /type Key = string \| null;/);
            assert.match(output, /type T = Record<Key & \(string \| number \| symbol\), number>;/);
        });

        it("keeps a named record key that can't be null as it is", () => {
            const Key = z.enum(["a", "b"]);
            assert.match(schemasOf({ Key, T: z.record(Key, z.number()) }), /type T = Record<Key, number>;/);
        });

        it("leaves null out of a union record key", () => {
            const key = z.union([z.string(), z.null()]).transform(key => key ?? "unknown");
            assert.match(schemaOf("T", z.record(key, z.number())), /type T = Record<string, number>;/);
        });

        it("removes null from literal keys but not from the same literal in value position", () => {
            const literal = z.literal(["a", null]);
            const key = literal.nullable().transform(k => k ?? "a");
            const T = z.record(key, literal);
            assert.ok(T.safeParse({ a: null }).success);
            assert.match(schemaOf("T", T), /type T = Record<"a", "a" \| null>;/);
        });

        it("drops null-only literal and piped inputs from union keys", () => {
            const key = z.union([z.string(), z.literal(null), z.null().transform(() => "a")])
                .nullable().transform(k => k ?? "a");
            assert.match(schemaOf("T", z.record(key, z.number())), /type T = Record<string, number>;/);
        });

        it("narrows a named nullable intersection only where it is used as a key", () => {
            const Key = z.intersection(z.string().nullable(), z.string().nullable()).transform(k => k ?? "a");
            const out = schemasOf({ Key, T: z.record(Key, z.number()) });
            assert.match(out, /type Key = \(string \| null\) & \(string \| null\);/);
            assert.match(out, /type T = Record<Key & \(string \| number \| symbol\), number>;/);
        });

        it("restricts transformed inputs to property keys without widening literal keys", () => {
            const Key = z.literal(["a", true, null]).nullable().transform(k => String(k));
            const T = z.record(Key, z.number());
            const U = z.record(z.unknown().nullable().transform(k => String(k)), z.number());
            assert.match(schemaOf("T", T), /type T = Record<"a", number>;/);
            const out = schemasOf({ Key, T, U });
            generatedSchemas.push(`${out}
                const valid: T = { a: 1 };
                const other: U = { b: 2 };
                // @ts-expect-error Only "a" is a valid literal key.
                const invalid: T = { b: 2 };
            `);
        });

        it("preserves undefined in a named key instead of widening the record to any", () => {
            const Key = z.literal(["a", undefined]).nullable().transform(k => k ?? "a");
            const T = z.record(Key, z.number());
            assert.ok(T.safeParse({ a: 1 }).success);
            assert.ok(!T.safeParse({ b: 2 }).success);
            const out = getZodSchemaAsTypeScript({ Key, T });
            assert.match(out, /type Key = "a" \| undefined \| null;/);
            generatedSchemas.push(`${out}
                const valid: T = { a: 1 };
                // @ts-expect-error The named key admits only "a".
                const invalid: T = { b: 2 };
            `);
        });

        it("allows only an empty object when the key input cannot match a property", () => {
            for (const key of [
                z.union([z.null(), z.undefined()]).transform(() => "unknown"),
                z.symbol().nullable().transform(k => k ?? Symbol()),
                z.boolean().transform(String),
                z.intersection(z.string().nullable(), z.number().nullable()).transform(String),
                z.intersection(z.literal("a").nullable(), z.literal("b").nullable()).transform(String),
            ]) {
                const T = z.record(key, z.number());
                assert.ok(T.safeParse({}).success);
                assert.ok(!T.safeParse({ a: 1 }).success);
                const out = getZodSchemaAsTypeScript({ T });
                assert.match(out, /type T = Record<string, never>;/);
                generatedSchemas.push(`${out}
                    const empty: T = {};
                    // @ts-expect-error No property name satisfies the key schema.
                    const invalid: T = { a: 1 };
                `);
            }
        });

    });

    // -----------------------------------------------------------------------
    // Readonly
    // -----------------------------------------------------------------------

    describe("z.readonly()", () => {

        it("emits Readonly<T>", () => {
            assert.match(schemaOf("T", z.readonly(z.string())), /type T = Readonly<string>;/);
        });

    });

    // -----------------------------------------------------------------------
    // Descriptions
    // -----------------------------------------------------------------------

    describe("type-level .describe()", () => {

        it("emits a line comment before the type declaration", () => {
            const out = schemaOf("T", z.object({ x: z.number() }).describe("A 2D point"));
            assert.match(out, /\/\/ A 2D point\ninterface T/);
        });

        it("handles a multi-line description by splitting into multiple comment lines", () => {
            const out = schemaOf("T", z.string().describe("line one\nline two"));
            assert.match(out, /\/\/ line one\n\/\/ line two\ntype T/);
        });

    });

    // -----------------------------------------------------------------------
    // Named type references
    // -----------------------------------------------------------------------

    describe("named type references", () => {

        it("uses the name of a schema entry when that type appears inline", () => {
            const Inner = z.object({ value: z.string() });
            const Outer = z.object({ inner: Inner });
            const out = schemasOf({ Inner, Outer });
            // Outer should reference Inner by name, not inline the definition again
            assert.match(out, /inner: Inner;/);
        });

        it("uses enum name in referencing object", () => {
            const Status = z.enum(["active", "inactive"]);
            const User = z.object({ status: Status });
            const out = schemasOf({ Status, User });
            assert.match(out, /status: Status;/);
        });

        it("distinguishes built-in types from later schema declarations with the same names", () => {
            const Status = z.enum(["in progress", "done"]);
            const Count = z.number();
            const Label = z.string();
            const Row = z.object({
                counts: z.partialRecord(Status, Count),
                lookup: z.record(z.string(), Status),
                info: z.object({ label: Label }).readonly(),
                at: z.date(),
            });
            const validator = createZodJsonValidator({ Row, Record: Status, Readonly: Count, Date: Label }, "Row");
            const input = { counts: { done: 1 }, lookup: { task: "done" }, info: { label: "today" }, at: new Date(0) };
            assert.ok(validator.validate(input).success);
            assert.ok(!validator.validate({ ...input, at: "today" }).success);
            const out = validator.getSchemaText();
            assert.match(out, /counts: globalThis\.Partial<globalThis\.Record<Record, Readonly>>;/);
            assert.match(out, /lookup: globalThis\.Record<string, Record>;/);
            assert.match(out, /label: Date;/);
            generatedSchemas.push(`${out}
                const row: Row = { counts: { done: 1 }, lookup: { task: "done" }, info: { label: "today" }, at: new Date(0) };
                // @ts-expect-error The partial record still restricts keys.
                const other: Row["counts"] = { other: 1 };
                // @ts-expect-error The built-in Readonly still prevents writes.
                row.info.label = "tomorrow";
                // @ts-expect-error The date field is not the user-defined string alias.
                row.at = "today";
            `);
        });

        it("qualifies Record for directly and conditionally empty key sets", () => {
            const Empty = z.record(z.never(), z.number());
            const Disjoint = z.record(z.intersection(z.enum(["a", "b"]), z.enum(["c", "d"])), z.number());
            const out = getZodSchemaAsTypeScript({ Record: z.string(), Empty, Disjoint });
            generatedSchemas.push(`${out}
                const empty: Empty & Disjoint = {};
                // @ts-expect-error Neither record accepts a property.
                const invalid: Empty | Disjoint = { a: 1 };
            `);
        });

        it("preserves Unicode type names, contextual identifiers and quoted property names", () => {
            const Part = z.object({ "part-number": z.number() });
            const name = "$\u0394\u0301_2";
            const out = schemasOf({ [name]: Part, type: z.array(Part) });
            assert.ok(out.includes(`type type = ${name}[];`));
            assert.match(out, /"part-number": number;/);
        });

        it("allows await as a property but not as a type name in a module", () => {
            // Unlike a script, each generated schema is compiled as a module with `export {}`.
            for (const inner of [z.object({ value: z.string() }), z.string()]) {
                const Wrapper = z.object({ await: inner });
                assert.match(schemasOf({ Await: inner, Wrapper }), /await: Await;/);
                assert.throws(
                    () => getZodSchemaAsTypeScript({ await: inner, Wrapper }),
                    /Invalid TypeScript type name "await"/
                );
            }
        });

        it("reports invalid top-level names only when rendering schema text", () => {
            const Item = z.object({ "part-number": z.number() });
            for (const name of ["", "Bad-Name", "2nd", "a\nb", "class", "string", "keyof"]) {
                assert.throws(() => getZodSchemaAsTypeScript({ Item, [name]: z.string() }), /Invalid TypeScript type name/);
            }
            const validator = createZodJsonValidator({ "Bad-Name": Item }, "Bad-Name");
            assert.throws(() => validator.getSchemaText(), /Invalid TypeScript type name "Bad-Name"/);
            assert.ok(validator.validate({ "part-number": 1 }).success);
        });

    });

    // -----------------------------------------------------------------------
    // Output format: interface vs type alias
    // -----------------------------------------------------------------------

    describe("output format", () => {

        it("uses 'interface' for object types", () => {
            const out = schemaOf("MyObj", z.object({ a: z.string() }));
            assert.match(out, /^interface MyObj/m);
            assert.doesNotMatch(out, /^type MyObj/m);
        });

        it("uses 'type ... =' for non-object types", () => {
            const out = schemaOf("MyStr", z.string());
            assert.match(out, /^type MyStr = string;/m);
            assert.doesNotMatch(out, /^interface MyStr/m);
        });

        it("separates multiple type declarations with a blank line", () => {
            const out = schemasOf({
                A: z.string(),
                B: z.number(),
            });
            // There should be a blank line between the two declarations
            assert.match(out, /type A = string;\n\ntype B = number;/);
        });

    });

    // -----------------------------------------------------------------------
    // Input schemas for transformations and pipelines
    // -----------------------------------------------------------------------

    describe("z.transform() and z.pipe()", () => {

        it("emits the JSON input type for a transform pipeline", () => {
            const DateTime = z.iso.datetime().transform(value => new Date(value));
            assert.match(schemaOf("DateTime", DateTime), /type DateTime = string;/);
        });

        it("emits the input schema for a pipeline", () => {
            const NumberFromString = z.string().pipe(z.coerce.number());
            assert.match(schemaOf("NumberFromString", NumberFromString), /type NumberFromString = string;/);
        });

        it("emits the JSON input of coerced number and date fields", () => {
            let calls = 0;
            const Entry = z.object({
                count: z.coerce.number<string>(),
                on: z.coerce.date<string>(),
            });
            const Wrapped = z.object({
                count: z.coerce.number().default(() => { calls++; return 1; }),
                on: z.coerce.date().optional().readonly(),
                total: z.coerce.number().refine(() => { calls++; return true; }).transform(value => { calls++; return value; }),
            });
            const Strict = z.object({ count: z.number(), on: z.date() });
            const out = getZodSchemaAsTypeScript({ Entry, Wrapped, Strict });
            assert.equal(calls, 0, "schema emission must not run defaults, refinements or transforms");
            assert.match(out, /interface Entry \{\s+count: number \| `\$\{number\}`;\s+on: string \| number;\s+\}/);
            assert.match(out, /interface Strict \{\s+count: number;\s+on: Date;\s+\}/);

            const parsed = Entry.parse({ count: "9", on: "2026-12-02" });
            assert.deepEqual(parsed, { count: 9, on: new Date("2026-12-02") });
            assert.deepEqual(Entry.parse({ count: 9, on: parsed.on.getTime() }), parsed);
            assert.ok(!Entry.safeParse({ count: "nine", on: "2026-12-02" }).success);
            assert.ok(!Entry.safeParse({ count: "9", on: "not a date" }).success);
            assert.ok(!Entry.safeParse({ count: "9" }).success);
            assert.ok(Wrapped.safeParse({ total: "2" }).success);
            assert.ok(Wrapped.safeParse({ count: "1", on: "2026-12-02", total: 2 }).success);
            assert.ok(!Strict.safeParse({ count: "9", on: new Date(0) }).success);
            assert.ok(!Strict.safeParse({ count: 9, on: "2026-12-02" }).success);
            generatedSchemas.push(`${out}
                const entries: Entry[] = [{ count: "9", on: "2026-12-02" }, { count: 9, on: ${parsed.on.getTime()} }];
                // @ts-expect-error the text is not a number
                const invalidCount: Entry = { count: "nine", on: "2026-12-02" };
                // @ts-expect-error a coerced date is still required
                const missingDate: Entry = { count: "9" };
                const wrapped: Wrapped[] = [{ total: "2" }, { count: "1", on: "2026-12-02", total: 2 }];
                // @ts-expect-error a number that is not coerced does not accept a string
                const strictCount: Strict = { count: "9", on: new Date(0) };
                // @ts-expect-error a date that is not coerced does not accept a string
                const strictDate: Strict = { count: 9, on: "2026-12-02" };
            `);
        });

        it("parenthesizes coerced numbers and dates where a union needs it", () => {
            const count = z.coerce.number(), on = z.coerce.date();
            const Rows = z.array(z.tuple([z.array(count), on.optional()]).rest(count));
            const input = [[["1", 2], "2026-12-02", "3", 4], [[]]];
            assert.ok(Rows.safeParse(input).success);
            const out = getZodSchemaAsTypeScript({ Rows, Limited: z.intersection(count, count.min(1)), Dates: z.record(z.string(), on.nullable()) });
            assert.match(out, /type Rows = \[\(number \| `\$\{number\}`\)\[\], \(string \| number\)\?, \.\.\.\(number \| `\$\{number\}`\)\[\]\]\[\];/);
            assert.match(out, /type Limited = \(number \| `\$\{number\}`\) & \(number \| `\$\{number\}`\);/);
            assert.match(out, /type Dates = Record<string, string \| number \| null>;/);
            generatedSchemas.push(`${out}
                const rows: Rows = ${JSON.stringify(input)};
                const dates: Dates = { a: "2026-12-02", b: 0, c: null };
            `);
        });

        // Checks JSON inputs of the type `Target` against both Zod and the generated type. Zod throws on the `unmergeable` ones.
        function assertIntersectionInputs(schema: Record<string, z.ZodType>, accepted: unknown[], unmergeable: unknown[]): string {
            const out = getZodSchemaAsTypeScript(schema);
            for (const input of accepted) {
                assert.ok(schema.Target.safeParse(input).success, `${JSON.stringify(input)} is valid for:\n${out}`);
            }
            for (const input of unmergeable) {
                assert.throws(() => schema.Target.safeParse(input), /Unmergable intersection/, `${JSON.stringify(input)} for:\n${out}`);
            }
            generatedSchemas.push([
                out,
                ...accepted.map((input, i) => `const accepted${i}: Target = ${JSON.stringify(input)};`),
                ...unmergeable.map((input, i) => `// @ts-expect-error Zod can't merge ${JSON.stringify(input)}\nconst rejected${i}: Target = ${JSON.stringify(input)};`),
            ].join("\n"));
            return out;
        }

        it("omits a coerced string input that the other side of an intersection keeps", () => {
            const count = z.coerce.number();
            const Entry = z.object({ count }).and(z.record(z.string(), z.unknown()));
            const out = assertIntersectionInputs({ Target: Entry }, [{ count: 9 }], [{ count: "9" }]);
            assert.match(out, /type Target = \{\s+count: number;\s+\} & Record<string, unknown>;/);
            assert.match(assertIntersectionInputs({ Target: count.and(z.unknown()) }, [9], ["9"]), /type Target = number & unknown;/);

            assertIntersectionInputs({ Target: z.object({ count }) }, [{ count: 9 }, { count: "9" }], []);
            assertIntersectionInputs({ Target: z.object({ count }).and(z.object({ count: z.coerce.number() })) }, [{ count: 9 }, { count: "9" }], []);
            assertIntersectionInputs({ Target: count.and(z.coerce.number()) }, [9, "9"], []);
        });

        it("finds the value that both sides of an intersection share", () => {
            const count = z.coerce.number(), kept = z.unknown();
            const entry = z.object({ count }), bag = z.record(z.string(), kept);
            const targets: z.ZodType[] = [
                bag.and(entry), entry.and(z.looseObject({})), entry.and(kept), entry.and(z.object({ count: kept.optional() })),
                entry.and(z.record(z.literal("count"), kept)), entry.and(z.record(z.enum(["count"]), kept)), z.record(z.enum(["count"]), count).and(bag),
                z.record(z.literal("count"), count).and(z.record(z.literal("count"), kept)),
                entry.and(z.object({ count: z.union([z.number(), z.string()]) })),
                entry.and(z.union([z.object({ count: kept }), bag])), z.union([entry, z.object({ name: z.string() })]).and(bag),
                entry.readonly().and(bag), entry.nullable().and(bag.nullable()), z.record(z.string(), count).and(bag),
                entry.and(entry).and(bag), entry.and(bag).and(entry), entry.and(entry.and(bag)),
                ...[count.optional(), count.nullable(), count.default(1), count.min(2)].map(field => z.object({ count: field }).and(bag)),
            ];
            for (const Target of targets) {
                assertIntersectionInputs({ Target }, [{ count: 9 }], [{ count: "9" }]);
            }
            assertIntersectionInputs({ Target: z.object({ size: entry }).and(bag) }, [{ size: { count: 9 } }], [{ size: { count: "9" } }]);
            for (const text of [z.string().trim(), z.coerce.string(), z.literal("9"), z.enum(["9"])]) {
                assertIntersectionInputs({ Target: count.and(text) }, [], ["9"]);
            }
        });

        it("omits the JSON inputs of a coerced date that an intersection can't merge", () => {
            const on = z.coerce.date(), iso = "2026-12-02", bag = z.record(z.string(), z.unknown());
            const out = assertIntersectionInputs({ Target: z.object({ on }).and(bag) }, [], [{ on: iso }, { on: 5 }]);
            assert.match(out, /type Target = \{\s+on: Date;\s+\} & Record<string, unknown>;/);
            assertIntersectionInputs({ Target: on.and(z.coerce.number()) }, [], ["5", 5]);
            assertIntersectionInputs({ Target: on.and(z.coerce.date()) }, [iso, 5], []);
        });

        it("declares the narrowed form of a named type once", () => {
            const kept = z.unknown();
            const Entry = z.object({ count: z.coerce.number() });
            const Bag = z.record(z.string(), kept);
            const out = assertIntersectionInputs({
                Entry, Bag, Target: Entry.and(Bag), Loose: Entry.and(z.looseObject({ id: z.string() })), Plain: Entry.and(z.object({ id: z.string() })), EntryParsed: z.string(),
            }, [{ count: 9 }], [{ count: "9" }]);
            assert.match(out, /interface Entry \{\s+count: number \| `\$\{number\}`;\s+\}/);
            assert.match(out, /type Target = EntryParsed2 & Bag;/);
            assert.match(out, /type Loose = EntryParsed2 & \{/);
            assert.match(out, /type Plain = Entry & \{/);
            assert.equal(out.match(/type EntryParsed2 = \{\s+count: number;\s+\};/g)?.length, 1);

            const Node = z.object({ count: z.coerce.number(), get next() { return Node.optional(); } });
            assertIntersectionInputs({ Node, Target: Node.and(Bag) }, [{ count: 9, next: { count: 9 } }], [{ count: "9" }, { count: 9, next: { count: "9" } }]);
            // The two joins differ only from the fourth level on, so they cannot share a form.
            const Pair = z.object({ count: z.coerce.number(), size: z.coerce.number(), get next() { return Pair.optional(); } });
            const Counts = z.object({ count: kept, get next() { return Turns.optional(); } });
            const Turns = z.object({ size: kept, get next() { return Counts.optional(); } });
            const Sizes = z.object({ size: kept, get next() { return Sizes.optional(); } });
            const turns = Pair.and(z.object({ count: kept, next: Counts.optional() }));
            const sizes = Pair.and(z.object({ count: kept, next: z.object({ count: kept, next: Sizes.optional() }).optional() }));
            const fourth = (count: unknown, size: unknown) => [{ count, size }, { count: "9", size: 9 }, { count: 9, size: "9" }, { count: 9, size: "9" }]
                .reduce((next, level) => ({ ...level, next }));
            const named = { Pair, Counts, Turns, Sizes };
            assertIntersectionInputs({ ...named, Other: sizes, Target: turns }, [fourth(9, "9")], []);
            assertIntersectionInputs({ ...named, Other: turns, Target: sizes }, [fourth("9", 9)], []);
            const Joined = Entry.and(Bag);
            assert.match(schemasOf({ Entry, Joined, Again: Joined.and(z.object({ id: z.string() })) }), /type Again = Joined & \{/);
            const List = z.object({ size: z.number(), get rest() { return List.optional(); } });
            assert.match(schemasOf({ List, Bag, Both: List.and(Bag) }), /type Both = List & Bag;/);
        });

        it("keeps the names of other generated types when a form is added", () => {
            const keyed = (name: string) => {
                const key = z.union([z.literal(name), z.number()]);
                return z.object({ one: z.record(key.or(z.literal("x")), z.string()), two: z.record(key.or(z.literal("y")), z.string()) });
            };
            const Entry = keyed("a").extend({ count: z.coerce.number() });
            const schema = { First: keyed("b"), Entry, RecordInputKey: z.string(), EntryParsed: z.string() };
            const keyTypes = (other: z.ZodType) => schemasOf({ Target: Entry.and(other), ...schema }).match(/^type RecordInputKey\d.*$/gm);
            const plain = keyTypes(z.object({ id: z.string() }));
            assert.equal(plain?.length, 2);
            assert.deepEqual(keyTypes(z.object({ count: z.unknown() })), plain);
        });

        it("limits the size of the narrowed forms of named types", () => {
            const schema: Record<string, z.ZodType> = {};
            let level: z.ZodType = z.coerce.number();
            for (let i = 0; i < 14; i++) {
                level = schema[`Level${i}`] = z.object({ left: level, right: level });
            }
            const size = schemasOf(schema).length;
            assert.ok(schemasOf({ ...schema, Target: level.and(z.record(z.string(), z.unknown())) }).length < 3 * size);

            // Counterparts that differ only in other fields give equal forms, which count once in either order.
            const shared = z.coerce.number(), kept = z.unknown();
            const Entry = z.object({ count: shared, size: shared, total: shared });
            const joins = Object.entries([
                {}, { size: z.coerce.number() }, { size: shared }, { total: z.coerce.number() }, { size: shared, total: shared },
            ].map(other => Entry.and(z.object({ count: kept, ...other })))).map(([i, join]): [string, z.ZodType] => [`Join${i}`, join]);
            const last: [string, z.ZodType] = ["Target", Entry.and(z.object({ size: kept }))];
            for (const order of [[...joins, last], [last, ...joins]]) {
                const text = assertIntersectionInputs({ Entry, ...Object.fromEntries(order) }, [{ count: "9", size: 9, total: "9" }], [{ count: 9, size: "9", total: 9 }]);
                assert.equal(text.match(/type EntryParsed/g)?.length, 2, text);
            }

            const fields = Array.from({ length: 10 }, (_, i) => `field${i}`);
            const Wide = z.object(Object.fromEntries(fields.map(name => [name, z.coerce.number()])));
            const out = schemasOf({ Wide, ...Object.fromEntries(fields.map(name => [`With_${name}`, Wide.and(z.object({ [name]: z.unknown() }))])) });
            assert.equal(out.match(/type WideParsed/g)?.length, 4);
            assert.match(out, /type With_field9 = Wide & \{/);
        });

        it("qualifies a narrowed date next to a declaration named Date", () => {
            const text = schemasOf({ Date: z.string(), Target: z.coerce.date().and(z.unknown()) });
            assert.match(text, /type Target = globalThis\.Date & unknown;/);
        });

        it("narrows a recursive type in the same way in each order of the declarations", () => {
            const Node = z.object({ count: z.coerce.number().and(z.unknown()), get next() { return Node.optional(); } });
            const First = Node.and(z.record(z.string(), z.unknown())), Second = Node.and(z.object({ name: z.string() }));
            for (const schema of [{ Node, First, Second }, { Node, Second, First }]) {
                assert.match(schemasOf(schema), /type Second = NodeParsed2? & \{/);
            }
        });

        describe("reads shared types a limited number of times", () => {
            // Doubling the depth of a chain doubles the types and the declarations that analyze them, so the
            // reads grow at most with the square of the depth and stay below a factor of four.
            const chains: [string, z.ZodType, (previous: z.ZodType, i: number) => z.ZodType][] = [
                ["an intersection without coercion", z.number(), previous => previous.and(previous)],
                ["an intersection with coercion", z.coerce.number(), previous => previous.and(previous)],
                ["a union", z.coerce.number(), previous => previous.or(previous)],
                ["an object", z.object({ count: z.coerce.number() }), previous => z.object({ left: previous, right: previous })],
            ];
            function countReads(first: z.ZodType, next: (previous: z.ZodType, i: number) => z.ZodType, depth: number): number {
                let reads = 0;
                const schema: Record<string, z.ZodType> = { Type0: first };
                for (let i = 1; i <= depth; i++) schema[`Type${i}`] = next(schema[`Type${i - 1}`], i);
                schema.Target = schema[`Type${depth}`].and(z.record(z.string(), z.unknown()));
                for (const type of Object.values(schema)) {
                    const def = type._zod.def;
                    Object.defineProperty(type._zod, "def", { configurable: true, get: () => { reads++; return def; } });
                }
                getZodSchemaAsTypeScript(schema);
                return reads;
            }
            for (const [name, first, next] of chains) {
                it(`in a chain of ${name}`, () => {
                    const reads = countReads(first, next, 6), doubled = countReads(first, next, 12);
                    assert.ok(doubled < 4 * reads, `${doubled} reads after ${reads}`);
                });
            }

            it("where each path has another overlap", () => {
                const entry = z.object({ count: z.coerce.number(), size: z.coerce.number() });
                const next = (previous: z.ZodType, i: number) => z.union(["a", "b"].map(name =>
                    previous.and(z.object({ [name + i]: z.string(), count: z.unknown() }))));
                const reads = countReads(entry, next, 10), deeper = countReads(entry, next, 12);
                assert.ok(deeper < 2 * reads, `${deeper} reads after ${reads}`);
            });

            it("and past the limit keeps all inputs of that declaration only", () => {
                const fields = Array.from({ length: 10_001 }, (_, i) => [`field${i}`, z.coerce.number().optional()]);
                const Target = z.object({ first: z.coerce.number(), others: z.object(Object.fromEntries(fields)) })
                    .and(z.object({ first: z.unknown(), others: z.unknown() }));
                const Simple = z.coerce.number().and(z.unknown());
                for (const schema of [{ Target, Simple }, { Simple, Target }]) {
                    const text = assertIntersectionInputs(schema, [{ first: 9, others: { field0: 9, field10000: 9 } }], []);
                    assert.match(text, /type Simple = number & unknown;/);
                    assert.doesNotMatch(text, /: number;/);
                }
            });
        });

        it("keeps a coerced string input next to a custom check function", () => {
            let calls = 0;
            const count = z.coerce.number(), kept = z.unknown(), on = z.coerce.date(), iso = "2026-12-02T00:00:00.000Z";
            const assign = (convert: (value: any) => unknown) => (payload: { value: unknown }) => { calls++; payload.value = convert(payload.value); };
            const toText = assign(String), toNumber = assign(Number), toDate = assign(value => new Date(value));
            const targets: [z.ZodType, unknown][] = [
                [count.check(toText).and(kept), "9"], [count.superRefine((_, context) => toText(context)).and(kept), "9"],
                [count.and(z.string().check(toNumber)), "9"], [on.and(z.string().check(toDate)), iso], [on.and(z.number().check(toDate)), 5],
                [on.check(assign(value => value.toISOString())).and(z.string()), iso],
                [z.object({ count: count.check(toText) }).and(z.record(z.string(), kept)), { count: "9" }],
            ];
            for (const [Target, input] of targets) {
                const before = calls;
                getZodSchemaAsTypeScript({ Target });
                assert.equal(calls, before, "schema emission must not run user code");
                assertIntersectionInputs({ Target }, [input], []);
            }
            for (const limited of [count.min(1).max(9), count.int(), count.multipleOf(3), count.refine(value => value > 0)]) {
                assertIntersectionInputs({ Target: limited.and(kept) }, [9], ["9"]);
            }
            assertIntersectionInputs({ Target: count.and(z.string().min(1).regex(/9/)) }, [], ["9"]);
        });

        it("keeps a coerced string input below an optional field with a check", () => {
            const Details = z.object({ count: z.coerce.number().optional() });
            const input = { details: { count: "9" } };
            assertIntersectionInputs({ Target: z.object({ details: Details.optional() }).and(z.unknown()) }, [], [input]);
            for (const details of [
                Details.optional().overwrite(() => ({})), Details.optional().refine(value => { delete value?.count; return true; }),
            ]) {
                const Target = z.object({ details }).and(z.unknown());
                assertIntersectionInputs({ Target }, [input], []);
                assert.doesNotMatch(assertIntersectionInputs({ Details, Target }, [input], []), /DetailsParsed/);
            }
        });

        it("keeps a coerced string input where the parsed values can be equal", () => {
            let calls = 0;
            const count = z.coerce.number(), entry = z.object({ count }), kept = z.unknown(), bag = z.record(z.string(), kept);
            const toNumber = z.unknown().transform(value => { calls++; return Number(value); });
            const targets: z.ZodType[] = [
                entry.and(z.object({})), entry.and(z.strictObject({ count })), entry.and(z.object({}).catchall(count)), entry.and(z.record(z.string(), count)),
                entry.and(z.object({ count: toNumber })), entry.and(z.object({ count: kept.overwrite(value => { calls++; return Number(value); }) })),
                entry.and(z.object({ count: kept.check(payload => { calls++; payload.value = Number(payload.value); }) })),
                entry.and(z.object({ count: z.lazy(() => { calls++; return z.coerce.number(); }) })),
                entry.and(z.object({ count: z.union([count, z.string()]) })), entry.and(z.union([z.object({ count: kept }), entry]).pipe(entry)),
                entry.and(z.object({ count: count.default(() => { calls++; return 1; }).refine(() => { calls++; return true; }) })),
                entry.and(z.object({}).or(bag)), z.record(z.string(), count).and(z.object({ count }).catchall(kept)),
                z.record(z.string(), count).overwrite(() => { calls++; return {}; }).and(bag), entry.and(bag.overwrite(() => { calls++; return { count: 9 }; })),
                entry.and(entry).overwrite(() => { calls++; return {} as { count: number }; }).and(bag), entry.and(bag.refine(value => { calls++; value.count = Number(value.count); return true; })),
            ];
            for (const Target of targets) {
                const before = calls;
                const out = getZodSchemaAsTypeScript({ Target });
                assert.equal(calls, before, "schema emission must not run user code");
                assert.ok(out.includes("number | `${number}`"), out);
                assertIntersectionInputs({ Target }, [{ count: 9 }, { count: "9" }], []);
            }
            assertIntersectionInputs({ Target: entry.and(z.record(z.literal("name"), kept)) }, [{ count: "9", name: "a" }], []);
            assertIntersectionInputs({ Target: count.and(z.codec(z.string(), z.number(), { decode: Number, encode: String })) }, ["9"], []);
            assertIntersectionInputs({ Target: entry.and(z.any()) }, [{ count: 9, extra: true }], []);
            assertIntersectionInputs({ Target: z.object({ text: count.transform(String) }).and(bag) }, [{ text: "9" }], []);
            assertIntersectionInputs({ Target: z.record(z.string(), count).and(z.object({ name: kept })) }, [{ count: "9", name: 1 }], []);

            // Zod 4.6 lets one side own a key that a constrained record on the other side rejects.
            const keys = z.string().regex(/^x-/), refined = z.enum(["count"]).refine(() => { calls++; return true; });
            const before = calls;
            const out = schemasOf({
                Counterpart: entry.and(z.record(keys, kept)), RefinedCounterpart: entry.and(z.record(refined, kept)),
                Values: z.record(keys, count).and(bag), RefinedValues: z.record(refined, count).and(kept),
            });
            assert.equal(calls, before, "schema emission must not run user code");
            assert.equal(out.split("number | `${number}`").length - 1, 4, out);
        });

        it("preserves input precedence for pipelines in arrays and optional tuples", () => {
            const Element = z.union([z.string(), z.number()]).transform(String).pipe(z.string());
            const values = schemaOf("Values", z.array(Element));
            const row = schemaOf("Row", z.tuple([Element.optional()]));

            assert.equal(values, "type Values = (string | number)[];\n");
            assert.equal(row, "type Row = [(string | number)?];\n");
            assertSchemasCompile([values, row]);
        });

        it("preserves input precedence through nested pipelines", () => {
            const Nested = z.union([z.string(), z.number()]).pipe(z.string()).pipe(z.string());
            assert.equal(schemaOf("Nested", Nested), "type Nested = string | number;\n");
        });

        it("preserves precedence for optional and multi-value literal pipeline inputs", () => {
            const OptionalElement = z.string().optional().transform(String);
            const MultiValueElement = z.literal(["active", "inactive"]).transform(String);
            const values = schemaOf("Values", z.array(OptionalElement));
            const statuses = schemaOf("Statuses", z.array(MultiValueElement));
            const row = schemaOf("Row", z.tuple([z.literal(["active", "inactive"]).transform(String).optional()]));

            assert.equal(values, "type Values = (string | undefined)[];\n");
            assert.equal(statuses, "type Statuses = (\"active\" | \"inactive\")[];\n");
            assert.equal(row, "type Row = [(\"active\" | \"inactive\")?];\n");
            assertSchemasCompile([values, statuses, row]);
        });

        it("preserves transformed runtime values during validation", () => {
            const Event = {
                Event: z.object({
                    dateTime: z.iso.datetime().transform(value => new Date(value)),
                }),
            };
            const validator = createZodJsonValidator(Event, "Event");
            assert.match(validator.getSchemaText(), /dateTime: string;/);

            const result = validator.validate({ dateTime: "2022-08-20T08:30:00.000Z" });
            assert.ok(result.success, "expected ISO date-time validation to succeed");
            assert.ok(result.data.dateTime instanceof Date);

            const invalidResult = validator.validate({ dateTime: "not-a-date" });
            assert.ok(!invalidResult.success, "expected invalid date-time validation to fail");
        });

        it("preserves explicit array-to-Set and tuple-array-to-Map transforms during validation and translation", async () => {
            const CollectionSchema = {
                Collections: z.object({
                    tags: z.array(z.string()).transform(items => new Set(items)),
                    entries: z.array(z.tuple([z.string(), z.number()])).transform(tuples => new Map(tuples)),
                }),
            };
            const validator = createZodJsonValidator(CollectionSchema, "Collections");
            const schemaText = validator.getSchemaText();
            assert.match(schemaText, /tags: string\[\];/);
            assert.match(schemaText, /entries: \[string, number\]\[\];/);

            // Validation with JSON array inputs produces Set and Map instances
            const valid = validator.validate({
                tags: ["apple", "banana", "apple"],
                entries: [["first", 1], ["second", 2]],
            });
            assert.ok(valid.success, "expected validation to succeed");
            assert.ok(valid.data.tags instanceof Set);
            assert.equal(valid.data.tags.size, 2);
            assert.ok(valid.data.tags.has("apple"));
            assert.ok(valid.data.tags.has("banana"));
            assert.ok(valid.data.entries instanceof Map);
            assert.equal(valid.data.entries.get("first"), 1);
            assert.equal(valid.data.entries.get("second"), 2);

            // Rejects invalid array elements
            const invalid = validator.validate({
                tags: [123],
                entries: [["first", 1]],
            });
            assert.ok(!invalid.success, "expected invalid collection element to fail validation");

            // Full translation path with stubbed language model
            const mockModel = {
                async complete() {
                    return {
                        success: true as const,
                        data: JSON.stringify({
                            tags: ["alpha", "beta"],
                            entries: [["count", 42]],
                        }),
                    };
                },
            };
            const translator = createJsonTranslator(mockModel, validator);
            const translationResult = await translator.translate("Provide sample collections");
            assert.ok(translationResult.success, "expected translation to succeed");
            assert.ok(translationResult.data.tags instanceof Set);
            assert.ok(translationResult.data.tags.has("alpha"));
            assert.ok(translationResult.data.entries instanceof Map);
            assert.equal(translationResult.data.entries.get("count"), 42);
        });

    });

    // -----------------------------------------------------------------------
    // Fallthrough: unknown type kind → any
    // -----------------------------------------------------------------------

    describe("unknown type kind", () => {

        it("emits 'any' for an unrecognized type kind", () => {
            // z.nan() is not explicitly handled — should fall through to 'any'
            const nan = z.nan();
            assert.match(schemaOf("T", nan), /any/);
        });

    });

});

// ---------------------------------------------------------------------------
// createZodJsonValidator
// ---------------------------------------------------------------------------

describe("createZodJsonValidator", () => {

    const SentimentSchema = {
        SentimentResponse: z.object({
            sentiment: z.enum(["negative", "neutral", "positive"])
                .describe("The sentiment of the text"),
        }),
    };

    describe("getTypeName()", () => {
        it("returns the target type name", () => {
            const v = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            assert.strictEqual(v.getTypeName(), "SentimentResponse");
        });
    });

    describe("getSchemaText()", () => {
        it("returns the TypeScript source for the schema", () => {
            const v = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            const text = v.getSchemaText();
            generatedSchemas.push(text);
            assert.match(text, /interface SentimentResponse/);
            assert.match(text, /"negative" \| "neutral" \| "positive"/);
        });

        it("is memoized (returns the same string reference on repeated calls)", () => {
            const v = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            const text = v.getSchemaText();
            generatedSchemas.push(text);
            assert.strictEqual(v.getSchemaText(), text);
        });
    });

    describe("validate() — success", () => {

        it("returns success for a valid object", () => {
            const v = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            const result = v.validate({ sentiment: "positive" });
            assert.ok(result.success, `expected success but got: ${JSON.stringify(result)}`);
            assert.deepStrictEqual(result.data, { sentiment: "positive" });
        });

    });

    describe("validate() — failure", () => {

        it("returns an error for an invalid object", () => {
            const v = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            const result = v.validate({ sentiment: "very-happy" });
            assert.ok(!result.success, "expected failure");
            assert.ok(result.message.length > 0, "expected non-empty error message");
        });

        it("includes the path in the error message", () => {
            const v = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            const result = v.validate({ sentiment: 123 });
            assert.ok(!result.success, "expected failure");
            // The path ["sentiment"] should appear in the message
            assert.match(result.message, /sentiment/);
        });

        it("fails for an empty object that is missing required fields", () => {
            const v = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            const result = v.validate({});
            assert.ok(!result.success, "expected failure for empty object");
        });

        it("fails for a deeply nested path error and includes the path", () => {
            const DeepSchema = {
                Root: z.object({
                    items: z.array(z.object({ count: z.number() })),
                }),
            };
            const v = createZodJsonValidator(DeepSchema, "Root");
            const result = v.validate({ items: [{ count: "not-a-number" }] });
            assert.ok(!result.success, "expected failure");
            assert.match(result.message, /items/);
        });

        it("separates multiple issues with a newline", () => {
            const MultiSchema = {
                Root: z.object({
                    a: z.number(),
                    b: z.number(),
                }),
            };
            const v = createZodJsonValidator(MultiSchema, "Root");
            const result = v.validate({ a: "x", b: "y" });
            assert.ok(!result.success, "expected failure for two invalid fields");
            // Two distinct issues should be produced and joined by a newline.
            assert.match(result.message, /\[("|')a\1\]/);
            assert.match(result.message, /\[("|')b\1\]/);
            assert.match(result.message, /\n/);
        });

    });

    describe("translator compatibility", () => {
        it("keeps instance validation for validators without schema preflight", async () => {
            const validator = createZodJsonValidator(SentimentSchema, "SentimentResponse");
            generatedSchemas.push(validator.getSchemaText());
            assert.equal(typeChatSchemaValidation in validator, false);

            let modelCalls = 0;
            const translator = createJsonTranslator({
                async complete() {
                    modelCalls++;
                    return { success: true as const, data: '{"sentiment":"positive"}' };
                }
            }, validator);

            const result = await translator.translate("positive sentiment");
            assert.ok(result.success);
            assert.deepStrictEqual(result.data, { sentiment: "positive" });
            assert.equal(modelCalls, 1);
        });
    });

});
