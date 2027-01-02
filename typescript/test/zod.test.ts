import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { createJsonTranslator, typeChatSchemaValidation } from "../dist/index.js";
import { createZodJsonValidator, getZodSchemaAsTypeScript, type ZodSchemaTextOptions } from "../dist/zod/index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Runs getZodSchemaAsTypeScript on a single named type and returns the result. */
function schemaOf<T extends z.ZodType>(name: string, type: T): string {
    return schemasOf({ [name]: type });
}

const generatedSchemas: string[] = [];

function schemasOf(schema: Record<string, z.ZodType>, options?: ZodSchemaTextOptions): string {
    const text = getZodSchemaAsTypeScript(schema, options);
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

    describe("lazy schemas", () => {

        const lazySchemasOf = (schema: Record<string, z.ZodType>) => schemasOf(schema, { evaluateLazy: true });
        const lazySchemaOf = (name: string, type: z.ZodType) => lazySchemasOf({ [name]: type });

        it("does not run lazy getters by default", () => {
            let calls = 0;
            const Name = z.lazy(() => { calls++; return z.string().optional(); });
            const Row = z.object({
                name: Name, names: z.array(Name), byId: z.record(z.string(), Name), byNumber: z.record(z.coerce.number(), Name),
                frozen: Name.readonly(), either: z.union([z.number(), Name]), piped: z.string().optional().pipe(Name)
            });
            const out = schemasOf({ Row });
            const text = createZodJsonValidator({ Row }, "Row").getSchemaText();
            assert.equal(calls, 0);
            assert.equal(text, out);
            assert.match(out, /name: any;/);
            assert.match(out, /names: any\[\];/);
        });

        it("evaluates lazy getters for a validator when asked", () => {
            const Comment: z.ZodType = z.object({ replies: z.array(z.lazy(() => Comment)) });
            const validator = createZodJsonValidator({ Comment }, "Comment", { evaluateLazy: true });
            assert.match(validator.getSchemaText(), /replies: Comment\[\];/);
            assert.ok(validator.validate({ replies: [{ replies: [] }] }).success);
        });

        it("does not change what a lazy schema accepts later", () => {
            let current: z.ZodType = z.string();
            const L = z.lazy(() => current);
            const Row = z.object({ value: L, values: z.record(z.string(), L.readonly()) });
            const control = z.lazy(() => current);
            assert.match(lazySchemasOf({ L, Row }), /type L = string;/);
            current = z.literal("ready");
            for (const type of [L, control]) {
                assert.ok(!type.safeParse("other").success);
                assert.ok(type.safeParse("ready").success);
            }
        });

        it("runs each lazy getter once per call", () => {
            let calls = 0;
            const Name = z.lazy(() => { calls++; return z.string(); });
            lazySchemaOf("Row", z.object({ a: Name, b: z.array(Name), c: z.record(z.string(), Name) }));
            assert.equal(calls, 1);
        });

        it("terminates when an object getter builds a new schema on every call", () => {
            const make = (): z.ZodType => z.object({ get children() { return z.array(make()); } });
            const Tree = z.lazy(make);
            const out = lazySchemasOf({ Tree });
            assert.match(out, /children: any\[\];/);
            assert.ok(Tree.safeParse({ children: [] }).success);

            const wide = (): z.ZodType => z.object({ get a() { return wide(); }, get b() { return wide(); }, get c() { return wide(); } });
            const Wide = lazySchemaOf("Wide", z.lazy(wide));
            assert.ok(Wide.length < 20_000, `${Wide.length} characters`);
        });

        it("requires a lazy property unless a missing value is known to be accepted", () => {
            const Name = z.string().optional();
            const Loop: z.ZodType = z.lazy(() => Loop).readonly();
            const LazyName = z.lazy(() => z.string().optional());
            const Row = z.object({
                lazyNamed: z.lazy(() => LazyName),
                lazyInput: z.lazy(() => z.string().optional()).pipe(z.string()),
                lazyFilled: z.lazy(() => z.string().default("none")).pipe(z.string()),
                named: z.lazy(() => z.lazy(() => Name)),
                piped: z.lazy(() => z.string().optional().pipe(z.string())),
                filled: z.lazy(() => z.string().default("none").pipe(z.string())),
                mapped: z.lazy(() => z.string().optional().transform(value => value ?? "none"))
            });
            const out = lazySchemasOf({ Name, LazyName, Row });
            assert.match(out, /lazyInput: string \| undefined;/);
            assert.match(out, /lazyFilled\?: string;/);
            assert.match(out, /named\?: Name;/);
            assert.match(out, /lazyNamed\?: LazyName;/);
            assert.match(getZodSchemaAsTypeScript({ Loop, Box: z.object({ value: Loop }) }, { evaluateLazy: true }), /value: Loop;/);
            assert.match(out, /piped: string \| undefined;/);
            assert.match(out, /filled\?: string;/);
            assert.match(out, /mapped\?: string \| undefined;/);
            assert.ok(!Row.safeParse({}).success);
            assert.ok(!Row.safeParse({ piped: "a" }).success);
            assert.ok(!Row.safeParse({ lazyInput: "a" }).success);
            assert.ok(Row.safeParse({ lazyInput: "a", piped: "a" }).success);
        });

        it("keeps the value type of a recursive record of readonly values", () => {
            const D: z.ZodType = z.record(z.string(), z.lazy(() => D).readonly());
            const N: z.ZodType = z.union([z.string(), z.record(z.coerce.number(), z.lazy(() => N).readonly())]);
            const out = lazySchemasOf({ D, N });
            assert.match(out, /type D = \{ \[key: string\]: Readonly<D> \};/);
            assertSchemasCompile([`${out}
const good: D = { child: { child: {} } };
const numbers: N = { 1: { "2": "a", "": "b" } };
// @ts-expect-error
const badValue: D = { child: 42 };
// @ts-expect-error
const badNumber: N = { 1: 42 };
// @ts-expect-error
const badKey: N = { a: "b" };`]);
            assert.ok(!D.safeParse({ child: 42 }).success);
        });

        it("lets a record key be missing when its lazy value accepts that", () => {
            const Row = z.record(z.enum(["a"]), z.lazy(() => z.string().optional()));
            assert.match(lazySchemasOf({ Row }), /type Row = globalThis\.Partial<Record<"a", string \| undefined>>;/);
            assert.ok(Row.safeParse({}).success);
        });

        it("uses the keys of a lazy record key", () => {
            const keys = z.enum(["a", "b"]);
            const Flags = z.record(z.lazy(() => keys), z.number());
            const Counts = z.record(z.lazy(() => z.coerce.number()), z.number());
            const Loop: z.ZodType = z.union([z.literal("a"), z.lazy(() => Loop)]);
            const Looped = z.record(Loop as z.ZodType<string>, z.number());
            assert.match(schemasOf({ Flags }), /type Flags = Record<string \| number, number>;/);
            const out = lazySchemasOf({ Flags, Counts });
            assertSchemasCompile([`${out}
const empty: Flags = {};
const flag: Flags = { a: 1 };
// @ts-expect-error
const badFlag: Flags = { c: 1 };
const counts: Counts = { 1: 1, "": 1 };
// @ts-expect-error
const badCount: Counts = { a: 1 };`]);
            for (const value of [{}, { a: 1 }]) assert.ok(Flags.safeParse(value).success);
            assert.ok(!Flags.safeParse({ c: 1 }).success);
            assert.ok(Counts.safeParse({ 1: 1, "": 1 }).success);
            assert.match(getZodSchemaAsTypeScript({ Looped }, { evaluateLazy: true }), /type Looped = /);
        });

        it("keeps nested recursive records with coerced keys short", () => {
            const lengthOf = (levels: number) => {
                const Tree: z.ZodType = z.union([z.string(), Array.from({ length: levels }).reduce<z.ZodType>(
                    type => z.record(z.coerce.number(), type), z.lazy(() => Tree))]);
                return lazySchemasOf({ Tree }).length;
            };
            assert.equal(lengthOf(24) - lengthOf(12), 2 * (lengthOf(12) - lengthOf(6)));
        });

        it("emits a named reference for a recursive lazy schema", () => {
            interface Comment { text: string; replies: Comment[]; }
            const Comment: z.ZodType<Comment> = z.object({
                text: z.string(),
                replies: z.array(z.lazy(() => Comment))
            });
            assert.match(lazySchemaOf("Comment", Comment), /replies: Comment\[\];/);
        });

        it("emits named references for mutually recursive lazy schemas", () => {
            interface Folder { files: File[]; }
            interface File { parent?: Folder | undefined; }
            const Folder: z.ZodType<Folder> = z.object({ files: z.array(z.lazy(() => File)) });
            const File: z.ZodType<File> = z.object({ parent: z.lazy(() => Folder).optional() });
            const out = lazySchemasOf({ Folder, File });
            assert.match(out, /files: File\[\];/);
            assert.match(out, /parent\?: Folder;/);
        });

        it("emits an unnamed lazy schema inline", () => {
            const Order = z.object({
                address: z.lazy(() => z.object({ city: z.string() })),
                tags: z.array(z.lazy(() => z.union([z.string(), z.number()]))),
                note: z.lazy(() => z.string().default("none"))
            });
            const out = lazySchemaOf("Order", Order);
            assert.match(out, /address: \{\s+city: string;\s+\};/);
            assert.match(out, /tags: \(string \| number\)\[\];/);
            assert.match(out, /note\?: string;/);
            assert.ok(Order.safeParse({ address: { city: "Oslo" }, tags: [] }).success);
        });

        it("emits any only where an unnamed lazy schema repeats", () => {
            interface Item { name: string; next: Item | null; }
            const Item: z.ZodType<Item> = z.object({ name: z.string(), next: z.lazy(() => Item).nullable() });
            const out = lazySchemasOf({ List: z.object({ first: Item }), Data: z.object({ value: z.json() }) });
            assert.match(out, /first: \{\s+name: string;\s+next: any \| null;\s+\};/);
            assert.match(out, /value: string \| number \| boolean \| null \| any\[\] \| Record<string, any>;/);
        });

        it("terminates when a lazy getter builds a new schema on every call", () => {
            const tree = (): z.ZodType => z.object({ value: z.string(), children: z.array(z.lazy(tree)) });
            assert.match(
                lazySchemaOf("Tree", tree()),
                /children: \{\s+value: string;\s+children: any\[\];\s+\}\[\];/
            );
        });

        it("terminates when a lazy getter returns itself or another lazy schema", () => {
            const cyclic: z.ZodType = z.lazy(() => cyclic);
            const rebuilt = (): z.ZodType => z.lazy(rebuilt);
            const defaulted = (): z.ZodType => z.lazy(() => defaulted().default("none"));
            for (const type of [cyclic, rebuilt(), defaulted()]) {
                assert.match(lazySchemaOf("List", z.array(type)), /type List = any\[\];/);
                assert.match(lazySchemaOf("Box", z.object({ value: type })), /value\??: any;/);
            }
        });

        it("emits recursive records in a form that TypeScript accepts", () => {
            const Json = z.json();
            const Tree: z.ZodType = z.record(z.string(), z.lazy(() => Node));
            const Node = z.union([z.number(), Tree]);
            const K: z.ZodType = z.union([z.string(), z.partialRecord(z.enum(["a", "b"]), z.lazy(() => K))]);
            const Count: z.ZodType = z.union([z.string(), z.record(z.coerce.number(), z.lazy(() => Count))]);
            const Twice: z.ZodType = z.union([z.string(), z.record(z.string(), z.lazy(() => z.lazy(() => Twice)))]);
            const out = lazySchemasOf({ Json, Tree, Node, K, Count, Twice });
            assert.match(out, /type Twice = string \| \{ \[key: string\]: Twice \};/);
            assert.match(out, /type Json = string \| number \| boolean \| null \| Json\[\] \| \{ \[key: string\]: Json \};/);
            assert.match(out, /type Tree = \{ \[key: string\]: Node \};/);
            assert.match(out, /type K = string \| \{ \[K2 in "a" \| "b"\]\?: K \};/);
            assert.match(out, /type Count = string \| TypeChatRecursiveCoercedNumberRecord<Count>;/);
            assert.match(out, /interface TypeChatRecursiveCoercedNumberRecord<V> \{ \[key: number\]: V; \[key: `\$\{number\}`\]: V; ""\?: V; \}/);
        });

        it("emits recursive readonly types in a form that TypeScript accepts", () => {
            const List: z.ZodType = z.union([z.string(), z.array(z.lazy(() => List)).readonly()]);
            const Pair: z.ZodType = z.union([z.string(), z.tuple([z.lazy(() => Pair), z.string()]).readonly()]);
            const Frozen: z.ZodType = z.lazy(() => Items).readonly();
            const Items = z.array(Frozen);
            const Row = z.tuple([z.string(), z.lazy(() => Rows).nullable()]);
            const Rows: z.ZodType = Row.readonly();
            const Wrapped: z.ZodType = z.union([z.string(), z.lazy(() => z.array(Wrapped).nullable()).readonly()]);
            const Both: z.ZodType = z.union([
                z.string(),
                z.intersection(z.array(z.lazy(() => Both)), z.array(z.unknown())).readonly()
            ]);
            const out = lazySchemasOf({ List, Pair, Frozen, Items, Row, Rows, Wrapped, Both });
            assert.match(out, /type Both = string \| \(\(readonly \(Both\)\[\]\) & Readonly<unknown\[\]>\);/);
            assert.match(out, /type List = string \| \(readonly \(List\)\[\]\);/);
            assert.match(out, /type Pair = string \| \(readonly \[Pair, string\]\);/);
            assert.match(out, /type Frozen = \(readonly Frozen\[\]\);/);
            assert.match(out, /type Rows = \(readonly \[string, Rows \| null\]\);/);
            assert.match(out, /type Wrapped = string \| \(\(readonly Wrapped\[\]\) \| null\);/);
        });

        it("keeps the element type of an array of readonly references", () => {
            const Tree: z.ZodType = z.union([z.string(), z.array(z.lazy(() => Tree).readonly())]);
            const Pair: z.ZodType = z.union([z.string(), z.tuple([z.lazy(() => Pair).nullable().readonly()])]);
            const Group: z.ZodType = z.union([z.string(), z.set(z.lazy(() => Group).readonly())]);
            const out = lazySchemasOf({ Tree, Pair, Group });
            assert.match(out, /type Pair = string \| \[Pair \| null\];/);
            assert.match(out, /type Group = string \| globalThis\.Set<Readonly<Group>>;/);
            assertSchemasCompile([`${out}
const tree: Tree = [["a"], "b"];
// @ts-expect-error
const badTree: Tree = [[42]];
// @ts-expect-error
const badPair: Pair = [[42]];`]);
            assert.ok(!Tree.safeParse([[42]]).success);
        });

        it("does not confuse recursive types with schemas named after built-in types", () => {
            const Record: z.ZodType = z.record(z.string(), z.lazy(() => Record).readonly());
            const Readonly: z.ZodType = z.object({ items: z.record(z.string(), z.lazy(() => Readonly)) });
            const out = lazySchemasOf({ Record, Readonly });
            assert.match(out, /type Record = \{ \[key: string\]: globalThis\.Readonly<Record> \};/);
            assert.match(out, /items: globalThis\.Record<string, Readonly>;/);
        });

        it("keeps Record for a record that is not recursive or is inside an object", () => {
            const Word = z.string();
            const Menu: z.ZodType = z.union([Word, z.object({ items: z.record(z.string(), z.lazy(() => Menu)) })]);
            const out = lazySchemasOf({ Word, Words: z.record(z.string(), Word), Menu });
            assert.match(out, /type Words = Record<string, Word>;/);
            assert.match(out, /items: Record<string, Menu>;/);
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
