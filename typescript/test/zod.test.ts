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

/** Checks that Zod and the emitted type of each schema, inline and with names, agree on the inputs. */
function assertInputs(name: string, schemas: Record<string, z.ZodType>[], valid: unknown[], invalid: unknown[]): void {
    const inputs = [...valid.map(input => ({ input, accepted: true })), ...invalid.map(input => ({ input, accepted: false }))];
    for (const schema of schemas) {
        const checks = inputs.map(({ input, accepted }, index) => {
            const text = JSON.stringify(input);
            assert.equal(schema[name].safeParse(input).success, accepted, text);
            return `const input${index}: Accepts<${text}> = ${accepted};`;
        });
        generatedSchemas.push(`${getZodSchemaAsTypeScript(schema)}
            type Accepts<T> = [T] extends [${name}] ? true : false;
            ${checks.join("\n")}
        `);
    }
}

/** The types of Zod 4.4.3 reject a nested union when one of its branches does not declare the outer tag. */
function asBranch(type: z.ZodType): any {
    return type;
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

        it("describes a prefaulted input the same way as a defaulted input", () => {
            let calls = 0;
            const Label = z.object({ text: z.string() });
            const Size = z.enum(["small", "large"]);
            const Order = z.object({
                id: z.string(),
                count: z.number().prefault(() => { calls++; return 1; }).describe("Items to send"),
                label: Label.prefault({ text: "none" }).readonly(),
                note: z.string().prefault(" none ").transform(value => { calls++; return value.trim(); }),
                sizes: z.array(Size.prefault("small")),
            });
            const out = getZodSchemaAsTypeScript({ Label, Order });
            assert.equal(calls, 0, "schema emission must not evaluate prefaults or transforms");
            assert.match(out, /\/\/ Items to send\s+count\?: number;/);
            assert.match(out, /label\?: Readonly<Label>;/);
            assert.match(out, /note\?: string;/);
            assert.match(out, /sizes: \("small" \| "large"\)\[\];/);
            const input = { id: "example", sizes: ["large"] };
            assert.deepEqual(Order.parse(input), { ...input, count: 1, label: { text: "none" }, note: "none" });
            assert.ok(!Order.safeParse({ ...input, count: true }).success);
            assert.ok(!Order.safeParse({ ...input, sizes: ["medium"] }).success);
            generatedSchemas.push(`${out}
                const minimal: Order = { id: "example", sizes: ["large"] };
                const full: Order = { ...minimal, count: 2, label: { text: "yes" }, note: "ok" };
                // @ts-expect-error prefaulted inputs still have a type
                const invalid: Order = { ...minimal, count: true };
                // @ts-expect-error array elements keep the prefaulted input type
                const invalidSize: Order = { ...minimal, sizes: ["medium"] };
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

        it("requires a tag that Zod needs to select a branch", () => {
            const Add = z.object({ kind: z.literal("add").prefault("add"), amount: z.number() });
            const Remove = z.object({ kind: z.literal("remove").default("remove"), id: z.string() });
            const Action = z.discriminatedUnion("kind", [Add, Remove]);
            for (const input of [{ amount: 5 }, { id: "x" }]) {
                assert.ok(!Action.safeParse(input).success);
                assert.ok(z.union([Add, Remove]).safeParse(input).success);
            }
            assert.deepEqual(Action.parse({ kind: "add", amount: 5 }), { kind: "add", amount: 5 });
            const assignments = `
                const add: Action = { kind: "add", amount: 5 };
                const remove: Action = { kind: "remove", id: "x" };
                // @ts-expect-error no branch is selected without the tag
                const untaggedAdd: Action = { amount: 5 };
                // @ts-expect-error no branch is selected without the tag
                const untaggedRemove: Action = { id: "x" };
            `;
            const inline = getZodSchemaAsTypeScript({ Action });
            assert.match(inline, /kind: "add";\s+amount: number;/);
            assert.match(inline, /kind: "remove";\s+id: string;/);
            generatedSchemas.push(inline + assignments);

            // The same objects accept a missing tag on their own and in a regular union.
            const named = getZodSchemaAsTypeScript({ Add, Remove, Action, Either: z.union([Add, Remove]) });
            assert.match(named, /type Action = Add & \{ kind: "add"; \} \| Remove & \{ kind: "remove"; \};/);
            assert.match(named, /type Either = Add \| Remove;/);
            generatedSchemas.push(`${named}${assignments}
                const alone: Add = { amount: 5 };
                const either: Either[] = [{ amount: 5 }, { id: "x" }];
            `);

            // A missing tag can still select the one branch that accepts it.
            const Selectable = z.discriminatedUnion("kind", [
                z.object({ kind: z.literal("add").optional(), amount: z.number() }),
                z.object({ kind: z.literal("remove"), id: z.string() }),
            ]);
            assert.deepEqual(Selectable.parse({ amount: 5 }), { amount: 5 });
            assert.ok(!Selectable.safeParse({ id: "x" }).success);
            generatedSchemas.push(`${getZodSchemaAsTypeScript({ Action: Selectable })}
                const untaggedAdd: Action = { amount: 5 };
                // @ts-expect-error a missing tag selects the other branch
                const untaggedRemove: Action = { id: "x" };
            `);

            // Zod versions differ on a prefault in only one branch, so follow the installed version.
            const Lone = z.discriminatedUnion("kind", [Add, z.object({ kind: z.literal("remove"), id: z.string() })]);
            const selectsAdd = Lone.safeParse({ amount: 5 }).success;
            assert.match(schemaOf("Lone", Lone), selectsAdd ? /kind\?: "add";/ : /kind: "add";/);

            // With a fallback, Zod tries the branches when the tag selects none.
            const Fallback = z.discriminatedUnion("kind", [Add, Remove], { unionFallback: true });
            assert.ok(Fallback.safeParse({ amount: 5 }).success);
            assert.match(getZodSchemaAsTypeScript({ Add, Remove, Fallback }), /type Fallback = Add \| Remove;/);
        });

        it("requires the tags of a nested discriminated union", () => {
            const Circle = z.object({ kind: z.literal("shape").prefault("shape"), type: z.literal("circle").prefault("circle"), r: z.number() });
            const Square = z.object({ kind: z.literal("shape").prefault("shape"), type: z.literal("square").prefault("square"), side: z.number() });
            const Shape = z.discriminatedUnion("type", [Circle, Square]);
            const Text = z.object({ kind: z.literal("text").prefault("text"), text: z.string() });
            const Item = z.discriminatedUnion("kind", [Shape, Text.readonly()]);
            assert.ok(Shape.safeParse({ type: "circle", r: 1 }).success);
            assert.ok(Item.safeParse({ kind: "shape", type: "circle", r: 1 }).success);
            assert.ok(!Item.safeParse({ type: "circle", r: 1 }).success);
            assert.ok(!Item.safeParse({ kind: "shape", r: 1 }).success);
            assert.ok(!Item.safeParse({ text: "x" }).success);
            const inline = getZodSchemaAsTypeScript({ Item });
            assert.match(inline, /type Item = \{\s+kind: "shape";\s+type: "circle";/);
            const named = getZodSchemaAsTypeScript({ Circle, Square, Shape, Text, Item });
            assert.match(named, /type Item = Shape & \{ kind: "shape"; \} \| Readonly<Text & \{ kind: "text"; \}>;/);
            generatedSchemas.push(`${named}
                const shape: Shape = { type: "circle", r: 1 };
            `);
            for (const out of [inline, named]) {
                generatedSchemas.push(`${out}
                    const items: Item[] = [{ kind: "shape", type: "circle", r: 1 }, { kind: "text", text: "x" }];
                    // @ts-expect-error the outer tag is missing
                    const noKind: Item = { type: "circle", r: 1 };
                    // @ts-expect-error the inner tag is missing
                    const noType: Item = { kind: "shape", r: 1 };
                    // @ts-expect-error the tag of a readonly branch is missing
                    const noText: Item = { text: "x" };
                `);
            }
        });

        it("requires a nested tag that has no literal values of its own", () => {
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Square = z.object({ kind: z.string().optional(), type: z.literal("square"), side: z.number() });
            const Text = z.object({ kind: z.literal("text"), text: z.string() });
            const Item = z.discriminatedUnion("kind", [z.discriminatedUnion("type", [Circle, Square]), Text]);
            assert.ok(Item.safeParse({ kind: "shape", type: "square", side: 1 }).success);
            assert.ok(!Item.safeParse({ type: "square", side: 1 }).success);
            const out = getZodSchemaAsTypeScript({ Square, Item });
            assert.match(out, /Square & \{ kind: "shape"; \}/);
            generatedSchemas.push(`${out}
                const square: Item = { kind: "shape", type: "square", side: 1 };
                // @ts-expect-error the outer tag is missing
                const noKind: Item = { type: "square", side: 1 };
            `);
        });

        it("limits an outer tag that a nested branch leaves open", () => {
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Text = z.object({ kind: z.literal("text"), text: z.string() });
            const side = { type: z.literal("square"), side: z.number() };
            const squares = [
                z.object(side), // no outer tag at all
                z.object({ kind: z.string(), ...side }),
                z.object({ kind: z.string().optional(), ...side }),
                z.object(side).readonly(),
                z.object(side).transform(value => value),
            ];
            for (const Square of squares) {
                const Shape = z.discriminatedUnion("type", [Circle, Square]);
                const Item = z.discriminatedUnion("kind", [asBranch(Shape), Text]);
                assert.ok(Item.safeParse({ kind: "shape", type: "square", side: 1 }).success);
                assert.ok(!Item.safeParse({ type: "square", side: 1 }).success);
                assert.ok(!Item.safeParse({ kind: "other", type: "square", side: 1 }).success);
                const inline = getZodSchemaAsTypeScript({ Item });
                assert.match(inline, /kind: "shape";\s+type: "square";|side: number;\s+\} & \{ kind: "shape"; \}/);
                const named = getZodSchemaAsTypeScript({ Square, Item });
                assert.match(named, /\| Square & \{ kind: "shape"; \} \|/);
                const all = getZodSchemaAsTypeScript({ Circle, Square, Shape, Text, Item });
                assert.match(all, /type Item = Shape & \{ kind: "shape"; \} \| Text;/);
                for (const out of [inline, named, all]) {
                    generatedSchemas.push(`${out}
                        const items: Item[] = [{ kind: "shape", type: "square", side: 1 }, { kind: "shape", type: "circle", r: 1 }];
                        const untagged = { type: "square" as const, side: 1 };
                        // @ts-expect-error the outer tag is missing
                        const noKind: Item = untagged;
                        const unknownTag = { kind: "other", type: "square" as const, side: 1 };
                        // @ts-expect-error no outer branch has this tag
                        const otherKind: Item = unknownTag;
                    `);
                }
            }
        });

        it("respects a branch that rejects unknown keys when it does not declare the outer tag", () => {
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Text = z.object({ kind: z.literal("text"), text: z.string() });
            const side = { type: z.literal("square"), side: z.number() };
            const strict = z.strictObject(side);
            const circle = { kind: "shape", type: "circle", r: 1 };
            const square = { type: "square", side: 1 };
            const taggedSquare = { kind: "shape", ...square };
            const nest = (Square: z.ZodType, first: z.ZodType = Circle): Record<string, z.ZodType>[] => {
                const Shape = z.discriminatedUnion("type", [asBranch(first), asBranch(Square)]);
                const Item = z.discriminatedUnion("kind", [asBranch(Shape), Text]);
                return [{ Item }, { Square, Item }, { Shape, Item }, { Circle, Square, Shape, Text, Item }];
            };
            for (const Square of [strict, strict.readonly(), strict.transform(value => value), z.object(side).catchall(z.number())]) {
                assertInputs("Item", nest(Square), [circle], [taggedSquare, square]);
                // Here a missing tag selects the nested union, and the square accepts that.
                assertInputs("Item", nest(Square, Circle.partial({ kind: true })), [circle, square], [taggedSquare]);
            }
            const kind = z.string().min(1);
            for (const Square of [
                z.object(side), z.looseObject(side),
                ...[z.string(), kind, kind.default("x"), kind.transform(value => value), z.union([z.number(), kind]), z.lazy(() => kind)]
                    .map(catchall => z.object(side).catchall(catchall)),
            ]) {
                assertInputs("Item", nest(Square), [circle, taggedSquare], [square, { ...taggedSquare, kind: "text" }]);
            }

            // Like in every emitted type, a check is not visible here.
            assert.match(schemaOf("Item", nest(z.object(side).catchall(kind.min(10)))[0].Item), /kind: "shape";\s+type: "square";/);
            assert.match(schemasOf(nest(strict)[1]), /Square & \{ kind: never; \}/);
        });

        it("does not run the catchall of a branch", () => {
            let calls = 0;
            const called = <T>(value: T): T => { calls++; return value; };
            const catchalls = [
                z.string().refine(() => called(true)),
                z.string().transform(value => called(value)),
                z.string().default(() => called("x")),
                z.lazy(() => called(z.string())),
                z.union([z.number({ error: () => called("not a number") }), z.boolean()]),
            ];
            for (const catchall of catchalls) {
                const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle") });
                const Square = z.object({ type: z.literal("square") }).catchall(catchall);
                const Shape = z.discriminatedUnion("type", [Circle, asBranch(Square)]);
                const Item = z.discriminatedUnion("kind", [asBranch(Shape), z.object({ kind: z.literal("text") })]);
                for (const schema of [{ Item }, { Square, Item }, { Shape, Item }] as Record<string, z.ZodType>[]) {
                    schemasOf(schema);
                }
            }
            assert.equal(calls, 0);
        });

        it("renders a recursive branch that rejects the outer tag with any choice of names", () => {
            const Leaf = z.object({ group: z.literal("node"), type: z.literal("leaf"), v: z.number() });
            const Folder = z.strictObject({ type: z.literal("folder"), get items(): z.ZodType { return z.array(Item); } });
            const Node = z.discriminatedUnion("type", [Leaf, asBranch(Folder)]);
            const Item: z.ZodType = z.discriminatedUnion("group", [asBranch(Node), z.object({ group: z.literal("note") })]);
            const leaf = { group: "node", type: "leaf", v: 1 };
            const folder = (...items: unknown[]) => ({ type: "folder", items });
            const valid = [folder(), folder(leaf, { group: "note" })];
            const invalid = [folder(folder()), folder({ group: "other" }), folder({ group: "node", ...folder() })];
            assertInputs("Folder", [{ Folder }, { Folder, Item }, { Folder, Node }, { Folder, Node, Item }], valid, invalid);
            assertInputs("Node", [{ Node }, { Leaf, Node }, { Node, Item }, { Leaf, Folder, Node, Item }], [leaf, ...valid], invalid);
            assert.match(schemasOf({ Node }), /items: \(NodeTagged \| /);
        });

        it("finds the way back to a type without a name through every kind of field", () => {
            const fields: ((item: z.ZodType) => z.ZodType)[] = [
                item => z.array(item), item => z.tuple([item]), item => z.tuple([]).rest(item), item => z.record(z.string(), item),
                item => z.map(z.string(), item), item => z.map(item, z.string()), item => z.set(item), item => z.object({ item }),
                item => z.union([item, z.null()]), item => z.intersection(item, z.object({})), item => z.intersection(z.object({}), item),
                item => item.optional(), item => item.nullable(), item => item.readonly(), item => item.transform(value => value),
                item => item.default({}), item => item.prefault({}),
            ];
            for (const field of fields) {
                const Leaf = z.object({ group: z.literal("node"), type: z.literal("leaf") });
                const Folder = z.strictObject({ type: z.literal("folder"), get content(): z.ZodType { return field(Item); } });
                const Node = z.discriminatedUnion("type", [Leaf, asBranch(Folder)]);
                const Item: z.ZodType = z.discriminatedUnion("group", [asBranch(Node), z.object({ group: z.literal("note") })]);
                assert.match(schemasOf({ Box: z.object({ item: Item }), Node }), /item: NodeTagged \| /);
            }
        });

        it("renders three types that lead to each other through branches that reject the outer tag", () => {
            const types: Record<string, z.ZodType> = {};
            for (const [name, next] of [["A", "B"], ["B", "C"], ["C", "A"]]) {
                const Leaf = z.object({ group: z.literal("in"), type: z.literal("leaf") });
                const Step = z.strictObject({ type: z.literal(name), get next(): z.ZodType { return z.array(types[`Item${next}`]); } });
                const Node = z.discriminatedUnion("type", [Leaf, asBranch(Step)]);
                const Item = z.discriminatedUnion("group", [asBranch(Node), z.object({ group: z.literal("end") })]);
                Object.assign(types, { [`Step${name}`]: Step, [`Node${name}`]: Node, [`Item${name}`]: Item });
            }
            const step = (type: string, ...next: unknown[]) => ({ type, next });
            const schemas = ["StepA", "StepB", "NodeA", "NodeB", "ItemA", "ItemB"].map(name => ({ [name]: types[name], NodeA: types.NodeA }));
            assertInputs("NodeA", [...schemas, types], [step("A", { group: "in", type: "leaf" }, { group: "end" })], [step("A", step("B")), step("B")]);
        });

        it("renders a branch that rejects the outer tag when an optional wrapper of the union has a name", () => {
            const Red = z.object({ cat: z.literal("color"), op: z.literal("red") });
            const End = z.object({ cat: z.literal("end") });
            const red = { cat: "color", op: "red" };
            const end = { cat: "end" };
            const cases: [(action: z.ZodType) => z.ZodType, (maybe: z.ZodType) => z.ZodType, (value: unknown) => unknown][] = [
                [action => action.optional(), maybe => maybe, value => value],
                [action => action.exactOptional(), maybe => maybe, value => value],
                [action => action.optional(), maybe => z.tuple([maybe]), value => [value]],
                [action => action.optional(), maybe => z.object({ child: maybe }), child => ({ child })],
            ];
            for (const [wrap, field, hold] of cases) {
                const Loop = z.strictObject({ op: z.literal("loop"), get then(): z.ZodType { return field(Maybe); } });
                const Pair = z.discriminatedUnion("op", [Red, asBranch(Loop)]);
                const Action = z.discriminatedUnion("cat", [asBranch(Pair), End]);
                const Maybe: z.ZodType = wrap(Action);
                const Box = z.object({ action: Action });
                const loop = (value: unknown) => ({ op: "loop", then: hold(value) });
                assertInputs("Pair", [{ Pair, Maybe }, { Pair, Maybe, Box }, { Pair, Box, Maybe }],
                    [red, loop(red), loop(end)], [end, loop(loop(end)), loop({ cat: "color", ...loop(end) })]);
            }
        });

        it("declares the limited form of a named union once", () => {
            const nest = (depth: number) => {
                const Red = z.object({ cat: z.literal("color"), op: z.literal("red") });
                const End = z.object({ cat: z.literal("end") });
                const types: Record<string, z.ZodType> = {};
                let Item: z.ZodType = End;
                for (let i = 1; i <= depth; i++) {
                    const Node = types[`Node${i}`] = z.discriminatedUnion("op", [Red, asBranch(z.strictObject({ op: z.literal("pair"), a: Item, b: Item }))]);
                    Item = z.discriminatedUnion("cat", [asBranch(Node), End]);
                }
                return { ...types, Item };
            };
            const end = { cat: "end" };
            const pair = { op: "pair", a: end, b: end };
            assertInputs("Item", [nest(1), nest(4)], [end, { cat: "color", op: "red" }], [pair, { cat: "color", ...pair }]);
            // Each union uses the one before it twice, so writing them in place would double the text every time.
            assert.ok(getZodSchemaAsTypeScript(nest(4)).length < 2_000);
            assert.ok(getZodSchemaAsTypeScript(nest(12)).length < 5_000);
        });

        it("gives each limited form of a named union a name that is free", () => {
            const Red = z.object({ cat: z.literal("color"), kind: z.literal("paint"), op: z.literal("red") });
            const Pair = z.discriminatedUnion("op", [Red, asBranch(z.strictObject({ op: z.literal("skip") }))]);
            const ByCat = z.discriminatedUnion("cat", [asBranch(Pair), z.object({ cat: z.literal("end") })]);
            const ByKind = z.discriminatedUnion("kind", [asBranch(Pair), z.object({ kind: z.literal("end") })]);
            const PairTagged = z.object({ pair: Pair, again: ByCat });
            const out = schemasOf({ Pair, ByCat, ByKind, PairTagged });
            assert.match(out, /type ByCat = PairTagged2 \| /);
            assert.match(out, /type ByKind = PairTagged3 \| /);
            assert.match(out, /interface PairTagged \{\s+pair: Pair;\s+again: ByCat;/);
            assert.match(out, /type PairTagged2 = [^;]+;[^;]+;[^;]+;\s+\} \| \{\s+cat: never;\s+op: "skip";\s+\};/);
            assert.match(out, /type PairTagged3 = [^;]+;[^;]+;[^;]+;\s+\} \| \{\s+kind: never;\s+op: "skip";\s+\};/);
        });

        it("reads the values of a union only for a tag", () => {
            let reads = 0;
            const Size = z.union([z.literal("small"), z.literal("large")]);
            const values = Size._zod.values;
            Object.defineProperty(Size._zod, "values", { get: () => { reads++; return values; } });
            schemasOf({ Order: z.object({ size: Size, sizes: z.array(Size) }) });
            assert.equal(reads, 0);
        });

        it("rejects an explicit undefined tag when Zod does", () => {
            const optional = z.object({ kind: z.literal("b").optional(), b: z.number() });
            const prefault = z.object({ kind: z.literal("b").prefault("b"), b: z.number() });
            const tag = z.literal(["a", undefined]);
            for (const kind of [tag.prefault("a"), tag.prefault("a").readonly(), tag.default("a").nullable(), tag.optional(), tag, z.literal("a").prefault("a")]) {
                for (const B of [optional, prefault]) {
                    for (const options of [undefined, { unionFallback: true }]) {
                        const A = z.object({ kind, a: z.number() });
                        const T = z.discriminatedUnion("kind", [A, B], options);
                        let accepted: boolean[] = [];
                        try {
                            accepted = [{ kind: undefined, a: 1 }, { kind: undefined, b: 1 }].map(input => T.safeParse(input).success);
                        }
                        catch {
                            continue; // Zod 4.4.3 throws when two branches accept a missing tag
                        }
                        for (const schema of [{ T }, { A, B, T }] as Record<string, z.ZodType>[]) {
                            generatedSchemas.push(`${getZodSchemaAsTypeScript(schema)}
                                const tagged: T = { kind: "a", a: 1 };
                                ${accepted[0] ? "" : "// @ts-expect-error Zod does not select this branch"}
                                const untaggedA: T = { kind: undefined, a: 1 };
                                ${accepted[1] ? "" : "// @ts-expect-error Zod does not select this branch"}
                                const untaggedB: T = { kind: undefined, b: 1 };
                            `);
                        }
                    }
                }
            }
        });

        it("does not limit the tag of a union with a fallback", () => {
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Text = z.object({ kind: z.literal("text").optional(), text: z.string() });
            const side = { type: z.literal("square"), side: z.number() };
            for (const Square of [z.object({ kind: z.string(), ...side }), z.object(side)]) {
                const Shape = z.discriminatedUnion("type", [Circle, Square]);
                // Only Text accepts a missing tag, but Zod tries every branch for an unknown one.
                const Item = z.discriminatedUnion("kind", [asBranch(Shape), Text], { unionFallback: true });
                assert.ok(Item.safeParse({ kind: "other", type: "square", side: 1 }).success);
                assert.ok(Item.safeParse({ text: "x" }).success);
                const inline = getZodSchemaAsTypeScript({ Item });
                const named = getZodSchemaAsTypeScript({ Square, Item });
                for (const out of [inline, named]) {
                    generatedSchemas.push(`${out}
                        const unknownTag = { kind: "other", type: "square" as const, side: 1 };
                        const items: Item[] = [unknownTag, { kind: "shape", type: "square", side: 1 }, { text: "x" }];
                    `);
                }
            }
        });

        it("accepts the same tags in a named branch and in an inline branch", () => {
            const circle = { type: z.literal("circle"), r: z.number() };
            const side = { type: z.literal("square"), side: z.number() };
            const Text = z.object({ kind: z.literal("text"), text: z.string() });
            const square = { type: "square", side: 1 };
            const getSchemas = (Circle: any, Square: any): Record<string, z.ZodType>[] => {
                const Shape = z.discriminatedUnion("type", [Circle, Square]);
                const Item = z.discriminatedUnion("kind", [Shape, Text]);
                return [{ Item }, { Square, Item }, { Circle, Square, Shape, Text, Item }];
            };

            // The tag has the values that lead to the nested union and also its own type.
            const Circle = z.object({ kind: z.literal(["shape", 1]), ...circle });
            const rejected = [square, { kind: "other", ...square }, { kind: "text", ...square }];
            assertInputs("Item", getSchemas(Circle, z.object({ kind: z.string(), ...side })),
                [{ kind: "shape", ...square }, { kind: 1, type: "circle", r: 1 }], [{ kind: 1, ...square }, ...rejected]);
            assertInputs("Item", getSchemas(Circle, z.object({ kind: z.number().optional(), ...side })),
                [{ kind: 1, ...square }], [{ kind: "shape", ...square }, ...rejected]);
            for (const kind of [z.unknown(), z.any()]) {
                assertInputs("Item", getSchemas(Circle, z.object({ kind, ...side })),
                    [{ kind: "shape", ...square }, { kind: 1, ...square }], rejected);
            }

            // A missing tag selects the nested union here, and any other tag still has to select it.
            const Untagged = z.object({ kind: z.literal("shape").optional(), ...circle });
            assertInputs("Item", getSchemas(Untagged, z.object({ kind: z.string().optional(), ...side })),
                [square, { kind: "shape", ...square }], [{ kind: "other", ...square }, { kind: "text", ...square }]);
            assertInputs("Item", getSchemas(Untagged, z.object(side)),
                [square, { kind: "shape", ...square }], [{ kind: "other", ...square }]);
        });

        it("keeps every tag that leads through two nested unions", () => {
            const Square = z.object({ kind: z.string(), type: z.literal("square"), group: z.literal("shape") });
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), group: z.literal("shape") });
            const Shape = z.discriminatedUnion("type", [Circle, Square]);
            const Note = z.object({ kind: z.literal("note"), group: z.literal("note") });
            const Item = z.discriminatedUnion("kind", [z.discriminatedUnion("group", [Shape, Note]), z.object({ kind: z.literal("text"), text: z.string() })]);
            const square = { type: "square", group: "shape" };
            assertInputs("Item", [{ Item }, { Square, Item }, { Shape, Item }],
                [{ kind: "shape", ...square }, { kind: "note", ...square }], [{ kind: "text", ...square }, square]);
        });

        it("combines two nested unions that use the same tag", () => {
            const Add = z.object({ kind: z.literal("add").prefault("add"), amount: z.number() });
            const Remove = z.object({ kind: z.literal("remove"), id: z.string() });
            const Clear = z.object({ kind: z.literal("clear").prefault("clear"), amount: z.number() });

            // A missing tag can select Add in the inner union, but not in the outer one, where Clear accepts it too.
            const Edit = z.discriminatedUnion("kind", [Add, Remove]);
            const Action = z.discriminatedUnion("kind", [Edit, Clear]);
            assertInputs("Action", [{ Action }, { Add, Action }, { Edit, Action }],
                [{ kind: "add", amount: 5 }, { kind: "remove", id: "x" }], [{ amount: 5 }, { id: "x" }]);

            // The declaration of the inner union already has every limit of the outer one.
            const Closed = z.discriminatedUnion("kind", [Add, Clear]);
            assert.match(schemasOf({ Closed, Remove, Either: z.discriminatedUnion("kind", [Closed, Remove]) }), /type Either = Closed \| Remove;/);

            // The fallback of the inner union does not open the outer one.
            const Note = z.object({ kind: z.string(), type: z.literal("note") });
            const Mark = z.object({ kind: z.literal("mark"), type: z.literal("mark") });
            const Inner = z.discriminatedUnion("kind", [Add.extend({ kind: z.literal("add").optional() }), z.discriminatedUnion("type", [Note, Mark])], { unionFallback: true });
            const Outer = z.discriminatedUnion("kind", [Inner, Remove]);
            assertInputs("Outer", [{ Outer }, { Note, Outer }, { Inner, Outer }],
                [{ amount: 5 }, { kind: "mark", type: "note" }], [{ kind: "other", type: "note" }, { type: "note" }]);
        });

        it("supports a tag with the name of an inherited property", t => {
            const Circle = z.object({ constructor: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Text = z.object({ constructor: z.literal("text"), text: z.string() });
            try {
                z.discriminatedUnion("constructor", [Circle, Text]).safeParse({});
            }
            catch {
                return t.skip("the installed Zod throws on this tag");
            }
            const square = { type: "square", side: 1 };
            for (const tag of [{}, { constructor: z.string().optional() }]) {
                const Square = z.object({ ...tag, type: z.literal("square"), side: z.number() });
                const Item = z.discriminatedUnion("constructor", [asBranch(z.discriminatedUnion("type", [Circle, Square])), Text]);
                assertInputs("Item", [{ Item }, { Square, Item }, { Circle, Square, Text, Item }],
                    [{ constructor: "shape", ...square }, { constructor: "text", text: "x" }], [square, { constructor: "other", ...square }]);
            }
        });

        it("requires the tag in the other branches when a missing tag selects one before the fallback", () => {
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Text = z.object({ kind: z.literal("text").optional(), text: z.string() });
            const side = { type: z.literal("square"), side: z.number() };
            const square = { type: "square", side: 1 };
            for (const Square of [z.object({ kind: z.string().prefault("shape"), ...side }), z.object({ kind: z.string().optional(), ...side }), z.object(side)]) {
                const Shape = z.discriminatedUnion("type", [Circle, Square]);
                const Item = z.discriminatedUnion("kind", [asBranch(Shape), Text], { unionFallback: true });
                assertInputs("Item", [{ Item }, { Square, Item }, { Circle, Square, Shape, Text, Item }],
                    [{ kind: "shape", ...square }, { kind: "other", ...square }, { text: "x" }], [square, { kind: "other", text: "x" }]);

                // Without a branch for a missing tag, Zod tries all of them.
                const Fallback = z.discriminatedUnion("kind", [asBranch(Shape), Text.required({ kind: true })], { unionFallback: true });
                assertInputs("Fallback", [{ Fallback }, { Square, Fallback }], [square, { kind: "other", ...square }], [{ text: "x" }]);
            }
        });

        it("limits an undeclared tag to the types of a catchall before the fallback", () => {
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Text = z.object({ kind: z.literal("text").optional(), text: z.string() });
            const square = { type: "square", side: 1 };
            const tags = ["other", 5, true, null, {}];
            const check = (catchall: z.ZodType, accepted: unknown[]) => {
                const Square = z.object({ type: z.literal("square"), side: z.number() }).catchall(catchall);
                const Shape = z.discriminatedUnion("type", [Circle, asBranch(Square)]);
                const Item = z.discriminatedUnion("kind", [asBranch(Shape), Text], { unionFallback: true });
                assertInputs("Item", [{ Item }, { Square, Item }, { Shape, Item }, { Circle, Square, Shape, Text, Item }],
                    [{ kind: "shape", type: "circle", r: 1 }, { text: "x" }, ...accepted.map(kind => ({ kind, ...square }))],
                    [square, ...tags.filter(kind => !accepted.includes(kind)).map(kind => ({ kind, ...square }))]);
            };
            check(z.number(), [5]);
            check(z.union([z.string().nullable(), z.boolean().default(true)]), ["other", true, null]);
            check(z.union([z.number(), z.nan()]), [5]);
            check(z.undefined(), []);
            // These catchalls have room for more than the primitive types, so the tag stays open.
            check(z.unknown(), tags);
            check(z.coerce.string(), tags);
        });

        it("rejects an explicit undefined in an open tag when a missing tag selects another branch", () => {
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle"), r: z.number() });
            const Text = z.object({ kind: z.literal("text").optional(), text: z.string() });
            for (const kind of [z.unknown(), z.any(), z.any().nullable(), z.any().pipe(z.unknown()), z.union([z.any(), z.string()]), z.unknown().optional(), z.union([z.string().optional(), z.number()]), z.union([z.string(), z.undefined()])]) {
                const Square = z.object({ kind, type: z.literal("square"), side: z.number() });
                const Shape = z.discriminatedUnion("type", [Circle, Square]);
                const Item = z.discriminatedUnion("kind", [Shape, Text], { unionFallback: true });
                assert.equal(Item.safeParse({ kind: undefined, type: "square", side: 1 }).success, false);
                assert.equal(Item.safeParse({ kind: "other", type: "square", side: 1 }).success, true);
                const schemas: Record<string, z.ZodType>[] = [{ Item }, { Square, Item }, { Shape, Item }, { Circle, Square, Shape, Text, Item }];
                for (const schema of schemas) {
                    generatedSchemas.push(`${getZodSchemaAsTypeScript(schema)}
                        const other: Item = { kind: "other", type: "square", side: 1 };
                        // @ts-expect-error An explicit undefined selects Text.
                        const missing: Item = { kind: undefined, type: "square", side: 1 };
                    `);
                }
            }
        });

        it("reads recursive and repeated tag types once", () => {
            let reads = 0;
            const unionOf = (first: z.ZodType, getSecond: () => z.ZodType) => {
                const options: [z.ZodType, z.ZodType] = [first, first];
                return z.union(Object.defineProperty(options, 1, { get: () => { reads++; return getSecond(); } }));
            };
            const Loop: z.ZodType = unionOf(z.number(), () => LoopInput);
            const LoopInput = Loop.catch(0);
            const names: Record<string, z.ZodType> = {};
            let Repeated: z.ZodType = z.number();
            for (let i = 0; i < 16; i++) {
                const inner = Repeated;
                names[`Repeated${i}`] = Repeated = unionOf(inner, () => inner);
            }
            const Circle = z.object({ kind: z.literal("shape"), type: z.literal("circle") });
            const Text = z.object({ kind: z.literal("text").optional(), text: z.string() });
            const getText = (Square: z.ZodType) => {
                const Shape = z.discriminatedUnion("type", [Circle, asBranch(Square)]);
                const Item = z.discriminatedUnion("kind", [Shape, Text], { unionFallback: true });
                reads = 0;
                const text = getZodSchemaAsTypeScript({ ...names, Item });
                assert.ok(reads < 1000, `${reads} reads`);
                return `${text} const valid: Item = { kind: 5, type: "square" };`;
            };
            const type = z.literal("square");
            generatedSchemas.push(getText(z.object({ kind: Loop, type })));
            for (const Square of [z.object({ kind: Repeated, type }), z.object({ type }).catchall(Repeated), z.object({ type }).catchall(z.intersection(Repeated, Repeated))]) {
                generatedSchemas.push(`${getText(Square)}
                    // @ts-expect-error The tag is a number.
                    const invalid: Item = { kind: "other", type: "square" };
                `);
            }
        });

        it("does not run the factory of a lazy branch", () => {
            let calls = 0;
            const Add = z.object({ kind: z.literal("add").optional(), type: z.literal("a"), amount: z.number() });
            const Remove = z.object({ kind: z.literal("remove"), type: z.literal("r"), id: z.string() });
            const Lazy = z.lazy(() => { calls++; return Add; });
            for (const branch of [Lazy, Lazy.readonly(), Lazy.transform(value => value), asBranch(z.discriminatedUnion("type", [Lazy, Remove.omit({ kind: true })]))]) {
                for (const options of [undefined, { unionFallback: true }]) {
                    const Action = z.discriminatedUnion("kind", [branch, Remove], options);
                    schemasOf({ Action });
                    schemasOf({ Lazy, Remove, Action });
                    schemasOf({ Action, Outer: z.discriminatedUnion("type", [asBranch(Action), z.object({ type: z.literal("x") })]) });
                }
            }
            const LazyOutput = z.number().optional().pipe(z.lazy(() => { calls++; return z.number().optional(); }));
            assert.match(schemaOf("Row", z.tuple([z.number().exactOptional(), LazyOutput])), /type Row = \[number, number \| undefined\];/);
            assert.equal(calls, 0, "schema emission must not run lazy factories");
        });

        it("does not run the factory of a lazy field in a branch", () => {
            let calls = 0;
            const lazy = z.lazy(() => { calls++; return z.string(); });
            const fields = [
                lazy, lazy.optional(), lazy.nullable(), lazy.prefault("add"), lazy.readonly(), lazy.transform(value => value),
                z.union([z.literal("add"), lazy]), z.intersection(z.string(), lazy), z.tuple([lazy.optional()]), z.record(z.string(), lazy)
            ];
            const Remove = z.object({ kind: z.literal("remove"), id: z.string() });
            for (const field of fields) {
                const Payload = z.object({ kind: z.literal("add").prefault("add"), payload: field });
                const Tag = z.object({ kind: field, amount: z.number() });
                for (const Add of [Payload, Tag]) {
                    for (const options of [undefined, { unionFallback: true }]) {
                        const Action = z.discriminatedUnion("kind", [asBranch(Add), Remove], options);
                        schemasOf({ Action });
                        schemasOf({ Add, Remove, Action });
                    }
                }
            }
            assert.equal(calls, 0, "schema emission must not run lazy factories");
        });

        it("requires the tag when a lazy branch could accept a missing one", () => {
            const Add = z.object({ kind: z.literal("add").optional(), type: z.literal("a"), amount: z.number() });
            const Remove = z.object({ kind: z.literal("remove").optional(), type: z.literal("r"), id: z.string() });
            const Clear = z.object({ kind: z.literal("clear"), type: z.literal("c") });
            const Reset = z.object({ kind: z.literal("reset").optional(), type: z.literal("x") });
            const acceptsUntagged = (union: z.ZodType) => {
                try {
                    return union.safeParse({ type: "a", amount: 5 }).success;
                }
                catch {
                    return false; // Zod 4.4.3 throws when two branches accept a missing tag
                }
            };
            for (const Lazy of [z.lazy(() => Remove), z.lazy(() => Remove).readonly(), z.lazy(() => Remove).transform(value => value)]) {
                const unions = [
                    z.discriminatedUnion("kind", [Add, Lazy, Clear]),
                    z.discriminatedUnion("kind", [Add, z.discriminatedUnion("type", [Lazy, Clear])]),
                    z.discriminatedUnion("kind", [Reset, z.discriminatedUnion("type", [Lazy, Add])]),
                ];
                for (const Action of unions) {
                    assert.ok(!acceptsUntagged(Action));
                    assert.match(schemasOf({ Action }), /kind: "add";/);
                    assert.match(schemasOf({ Add, Action }), /Add & \{ kind: (?:"add"|\{\} \| null); \}/);
                }
                // No branch outside of the nested union accepts a missing tag here, so Zod selects the nested one.
                for (const Edit of [z.discriminatedUnion("type", [Lazy, Add]), z.discriminatedUnion("type", [Lazy, Add.omit({ kind: true })])]) {
                    const Action = z.discriminatedUnion("kind", [Clear, asBranch(Edit)]);
                    assert.ok(acceptsUntagged(Action));
                    assert.doesNotMatch(schemasOf({ Action }), /kind: (?:"add"|\{\} \| null);/);
                }
            }
        });

        it("visits options that unions share only once", () => {
            const Leaf = z.object({ kind: z.literal("leaf") });
            const { def } = Leaf._zod;
            let visits = 0;
            Object.defineProperty(Leaf._zod, "def", { get: () => { visits++; return def; } });
            const schema: Record<string, z.ZodType> = { Leaf };
            let Shared: any = Leaf;
            for (let depth = 0; depth < 14; depth++) {
                schema[`Shared${depth}`] = Shared = z.union([Shared, Shared]);
            }
            const Item = z.discriminatedUnion("kind", [Shared, z.object({ kind: z.literal("other") })]);
            for (const type of [Item, z.tuple([z.any().optional().pipe(Shared)])]) {
                visits = 0;
                schemasOf({ ...schema, T: type });
                assert.ok(visits < 200, `${visits} visits`);
            }
        });

        it("does not mix up unions that share their options", () => {
            const Add = z.object({ kind: z.literal("add").default("add"), type: z.literal("a").default("a"), amount: z.number() });
            const Remove = z.object({ kind: z.literal("remove").default("remove"), type: z.literal("r").default("r"), id: z.string() });
            const Action = z.discriminatedUnion("kind", [Add, Remove]);
            const Typed = z.discriminatedUnion("type", Action.options);
            const Either = z.union(Action.options);
            const Fallback = z.discriminatedUnion("kind", Action.options, { unionFallback: true });
            const noKind = { type: "a", amount: 5 };
            const noType = { kind: "add", amount: 5 };
            assert.ok(!Action.safeParse(noKind).success && Action.safeParse(noType).success);
            assert.ok(Typed.safeParse(noKind).success && !Typed.safeParse(noType).success);
            assert.ok(Either.safeParse({ amount: 5 }).success && Fallback.safeParse({ amount: 5 }).success);

            const Envelope = z.object({
                action: Action,
                // Clones and equal unions still use the name.
                clones: z.tuple([Action.describe("clone"), Action.meta({ id: "clone" }), z.discriminatedUnion("kind", Action.options)]),
                typed: Typed,
                either: Either,
                fallback: Fallback,
            });
            const unions = Object.entries({ Action, Typed, Either, Fallback });
            // The last entry used to give its name to all of them, so put each one last.
            for (const last of unions) {
                const out = getZodSchemaAsTypeScript(Object.fromEntries([...unions.filter(entry => entry !== last), last, ["Envelope", Envelope]]));
                assert.match(out, /action: Action;\s+clones: \[Action, Action, Action\];\s+typed: Typed;\s+either: Either;\s+fallback: Fallback;/);
            }

            // A union without a name is emitted inline, not as the named union with the same options.
            for (const [name, union] of unions) {
                generatedSchemas.push(`${getZodSchemaAsTypeScript({ [name]: union, Envelope })}
                    const action: Envelope["action"] = { kind: "add", amount: 5 };
                    // @ts-expect-error the discriminator is missing
                    const noKind: Envelope["action"] = { type: "a", amount: 5 };
                    const typed: Envelope["typed"] = { type: "a", amount: 5 };
                    // @ts-expect-error the discriminator is missing
                    const noType: Envelope["typed"] = { kind: "add", amount: 5 };
                    const either: Envelope["either"] = { amount: 5 };
                    const fallback: Envelope["fallback"] = { amount: 5 };
                `);
            }
        });

        it("keeps the reference to a named tag type", () => {
            const Kind = z.enum(["circle", "square"]);
            const Item = z.discriminatedUnion("kind", [z.object({ kind: Kind }), z.object({ kind: z.literal("text") })]);
            assert.match(schemasOf({ Kind, Item }), /kind: Kind;/);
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

        it("lets the input leave out trailing slots that Zod fills in", () => {
            const Settings = z.object({
                range: z.tuple([z.number().optional(), z.number().prefault(10)]).prefault([0, 10]),
                size: z.tuple([z.number(), z.number().default(2).readonly(), z.string().prefault("3").transform(Number)]).optional(),
            });
            assert.deepEqual(Settings.parse({ range: [5], size: [1] }), { range: [5, 10], size: [1, 2, 3] });
            assert.ok(!Settings.safeParse({ size: [] }).success);
            const out = getZodSchemaAsTypeScript({ Settings });
            assert.match(out, /range\?: \[number\?, number\?\];/);
            generatedSchemas.push(`${out}
                const short: Settings = { range: [5], size: [1] };
                const full: Settings = { range: [5, 6], size: [1, 2, "3"] };
                // @ts-expect-error the first slot has no default
                const empty: Settings = { size: [] };
            `);
        });

        it("requires an exactOptional slot before a slot that Zod fills in", () => {
            const exact = z.number().exactOptional();
            const filled = z.number().prefault(2);
            const inputs = [[], [1], [1, 3]];
            for (const first of [exact, exact.readonly(), exact.transform(value => value)]) {
                assertInputs("Row", [{ Row: z.tuple([first, filled]) }, { Row: z.tuple([first, filled, exact]) }], inputs.slice(1), inputs.slice(0, 1));
                // Zod drops the slot when nothing after it has a value, and then it can be left out.
                assertInputs("Row", [{ Row: z.tuple([first.optional(), filled]) }, { Row: z.tuple([exact, exact]) }], inputs, []);
            }
            assert.match(schemaOf("Row", z.tuple([exact, filled])), /type Row = \[number, number\?\];/);
        });

        it("does not accept undefined for an exactOptional input", () => {
            const exact = z.number().exactOptional();
            const filled = z.number().prefault(2);
            for (const Slot of [exact, exact.readonly(), exact.transform(value => value), exact.readonly().transform(value => value).readonly(), exact.nullable()]) {
                const Row = z.tuple([Slot, filled]);
                const List = z.array(Slot);
                assert.ok(Row.safeParse([1, 3]).success && List.safeParse([1]).success);
                assert.ok(!Row.safeParse([undefined, 3]).success && !List.safeParse([undefined]).success);
                for (const schema of [{ Row, List }, { Slot, Row, List }] as Record<string, z.ZodType>[]) {
                    generatedSchemas.push(`${getZodSchemaAsTypeScript(schema)}
                        const row: Row = [1, 3];
                        const list: List = [1];
                        // @ts-expect-error Zod rejects undefined for the first slot
                        const undefinedSlot: Row = [undefined, 3];
                        // @ts-expect-error Zod rejects undefined for the element
                        const undefinedElement: List = [undefined];
                    `);
                }
            }
            assert.match(schemaOf("T", z.array(exact)), /type T = number\[\];/);
            // An outer optional() accepts undefined again.
            assert.match(schemaOf("T", z.array(exact.optional())), /type T = \(number \| undefined\)\[\];/);
            assert.match(schemaOf("T", z.array(z.literal(["a", "b"]).exactOptional())), /type T = \("a" \| "b"\)\[\];/);
        });

        it("accepts undefined for an exactOptional input when the inner schema replaces it", () => {
            const filled = [z.number().default(1), z.number().prefault(1), z.number().default(1).readonly(), z.number().prefault(1).nullable()];
            for (const inner of filled) {
                const Slot = inner.exactOptional();
                const List = z.array(Slot);
                const Table = z.record(z.string(), Slot);
                assert.deepEqual(List.parse([undefined, 2]), [1, 2]);
                assert.deepEqual(Table.parse({ x: undefined }), { x: 1 });
                for (const schema of [{ List, Table }, { Slot, List, Table }] as Record<string, z.ZodType>[]) {
                    generatedSchemas.push(`${getZodSchemaAsTypeScript(schema)}
                        const list: List = [undefined, 2];
                        const table: Table = { x: undefined };
                    `);
                }
            }
            assert.match(schemaOf("T", z.array(filled[0].exactOptional())), /type T = \(number \| undefined\)\[\];/);
            assert.match(schemaOf("T", z.array(filled[0].exactOptional().transform(value => value))), /type T = \(number \| undefined\)\[\];/);
        });

        it("requires a trailing slot unless Zod is sure to fill it in", () => {
            let calls = 0;
            const count = (value: number) => () => { calls++; return value; };
            const number = z.number();
            const next = number.min(2).default(count(3));
            const rejected = [
                number.default(count(1)).optional().pipe(next), // the first default stops the second one
                number.prefault(count(1)).optional().pipe(next).readonly(),
                number.min(2).prefault(count(1)),
                number.optional().pipe(z.lazy(() => { calls++; return number; })),
            ];
            const accepted = [
                number.optional().pipe(next),
                number.default(count(5)),
                number.prefault(count(5)).nullable(),
                number.nullable().prefault(null).readonly(),
                z.literal(5).prefault(count(5) as () => 5).transform(value => value),
                number.default(count(1)).optional().pipe(number.min(2).optional()), // Zod can drop this one
            ];
            const rows = (slots: z.ZodType[]) => slots.map(slot => ({ Row: z.tuple([slot]) }));
            for (const schema of [...rows(rejected), ...rows(accepted)]) schemasOf(schema);
            // Zod accepts [] here, but only the factory can tell.
            assert.match(schemaOf("Row", z.tuple([number.min(2).prefault(count(5))])), /type Row = \[number\];/);
            assert.equal(calls, 0, "schema emission must not run a factory");
            assertInputs("Row", rows(rejected), [[5]], [[]]);
            assertInputs("Row", rows(accepted), [[], [5]], []);
        });

        it("keeps an input optional through nullable", () => {
            const Count = z.number().prefault(1).nullable();
            const Settings = z.object({ range: z.tuple([Count]).prefault([1]), count: Count.describe("Items to send") });
            assert.deepEqual(Settings.parse({ range: [] }), { range: [1], count: 1 });
            assertInputs("Settings", [{ Settings }, { Count, Settings }],
                [{}, { range: [] }, { range: [null], count: null }, { range: [2], count: 2 }], [{ count: "2" }, { range: [2, 3] }]);
            assert.match(schemaOf("Settings", Settings), /\/\/ Items to send\s+count\?: number \| null;/);

            // A tag that Zod needs stays required and still accepts null.
            const A = z.object({ kind: z.literal("a").prefault("a").nullable(), a: z.number() });
            const B = z.object({ kind: z.literal("b").prefault("b"), b: z.number() });
            const Item = z.discriminatedUnion("kind", [A, B]);
            assertInputs("Item", [{ Item }, { A, B, Item }], [{ kind: null, a: 1 }, { kind: "a", a: 1 }], [{ a: 1 }, { b: 1 }]);
        });

        it("requires a slot before a required slot", () => {
            const Row = z.tuple([z.number().optional(), z.number().prefault(1), z.string(), z.number().prefault(2)]).rest(z.boolean());
            assert.deepEqual(Row.parse([5, 6, "a"]), [5, 6, "a", 2]);
            assert.ok(!Row.safeParse([5]).success);
            assert.ok(!Row.safeParse(["a"]).success);
            const out = getZodSchemaAsTypeScript({ Row });
            assert.match(out, /type Row = \[number \| undefined, number, string, number\?, \.\.\.boolean\[\]\];/);
            generatedSchemas.push(`${out}
                const rows: Row[] = [[5, 6, "a"], [5, 6, "a", 7, true]];
                // @ts-expect-error the string slot is missing
                const short: Row = [5];
                // @ts-expect-error a slot with a prefault cannot be skipped
                const skipped: Row = ["a"];
            `);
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
