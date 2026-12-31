import { z } from "zod";
import { success, error } from '../result.js';
import { TypeChatJsonValidator } from '../typechat.js';

/**
 * Returns a JSON validator for a given Zod schema. The schema is supplied as an object where each property provides
 * a name for an associated Zod type. The `validate` method of the returned object validates a JSON object against the
 * supplied schema, the `getSchemaText` method obtains the TypeScript source text representation of the schema, and
 * the `getTypeName` method obtains the name of the given target type in the schema.
 * @param schema A schema object where each property provides a name for an associated Zod type.
 * @param targetType The name in the schema of the target type for JSON validation.
 * @returns A `TypeChatJsonValidator<z.infer<T[K]> & object>`, where T is the schema and K is the target type name.
 */
export function createZodJsonValidator<T extends Record<string, z.ZodType>, K extends keyof T & string>(schema: T, typeName: K): TypeChatJsonValidator<z.infer<T[K]> & object> {
    let schemaText: string;
    const validator: TypeChatJsonValidator<z.infer<T[K]> & object> = {
        getSchemaText: () => schemaText ??= getZodSchemaAsTypeScript(schema),
        getTypeName: () => typeName,
        validate
    };
    return validator;

    function validate(jsonObject: object) {
        const result = schema[typeName].safeParse(jsonObject);
        if (!result.success) {
            return error(result.error.issues.map(({ path, message }) => `${path.map(key => `[${JSON.stringify(key)}]`).join("")}: ${message}`).join("\n"), { data: jsonObject });
        }
        return success(result.data as z.infer<T[K]> & object);
    }
}

// ZodTypeKind is the union of all type-discriminant strings defined by Zod v4.
// `z.core` is part of Zod v4's public API (exported from `zod/v4/classic/external.d.ts`).
// Using this type (rather than plain `string`) means the compiler enforces that
// every case label in switch statements is a legitimate Zod type kind.
type ZodTypeKind = z.core.$ZodTypeDef["type"];

function getTypeDef(type: z.core.$ZodType) {
    return (type as z.core.$ZodTypes)._zod.def;
}

function getTypeKind(type: z.ZodType): ZodTypeKind {
    return getTypeDef(type).type;
}

function getTypeIdentity(type: z.core.$ZodType): object {
    const def = getTypeDef(type);
    switch (def.type) {
        case "object":
            return def.shape;
        case "enum":
            return def.entries;
        case "union":
            return def.options;
    }
    return type;
}

function isKeyLiteral(value: z.core.util.Literal): value is string | number {
    return typeof value === "string" || typeof value === "number";
}

// Keep child expressions by reference. Expanding every prefix of a named union
// would take quadratic space even though the emitted declarations are linear.
type KeyExpression = string | {
    operator: " | " | " & ";
    terms: KeyExpression[];
    references: number;
    alias?: string;
};
interface RecordKey {
    expression: KeyExpression;
    // Reuse a declared name by default. "narrow" removes non-key members from
    // that type; "inline" uses the projected input instead of the declaration.
    reference?: "narrow" | "inline";
    literal?: string | number;
    // A union like "a" | number contains a literal, but Zod does not enumerate
    // its keys to check for missing values.
    hasLiterals?: boolean;
    enumerated?: boolean;
    mayBeEmpty?: boolean;
}

// Only a proven rejection lets a union skip a branch. An unknown result may
// still win the union, even though it cannot justify omitting a key on its own.
type MissingValue = "rejected" | "unknown" | "undefined" | "defaulted" | "handled";

function acceptsMissing(result: MissingValue): boolean {
    return result !== "rejected" && result !== "unknown";
}

function isUnconstrainedPrimitive(type: z.core.$ZodType): boolean {
    const def = getTypeDef(type);
    return (def.type === "string" || def.type === "number" || def.type === "boolean") &&
        !def.checks?.length && !("check" in def) && !("format" in def);
}

function isCoerced(type: z.core.$ZodType): boolean {
    const def = getTypeDef(type);
    return "coerce" in def && !!def.coerce;
}

// The kinds of values that a coerced number or date can accept or return.
const enum ValueKind {
    None = 0,
    String = 1,
    Number = 2,
    Date = 4,
    Any = 15 // includes kinds that aren't listed here
}

// Alternative schemas for one value, of which any can supply the parsed result.
type Counterpart = readonly z.core.$ZodType[];

// What the other sides of the enclosing intersections do with the value that a schema describes.
interface Overlap {
    counterparts: readonly Counterpart[];
    // Kinds of input for which the sides return different kinds of values, so Zod can't merge them.
    unmergeable: number;
}

const noOverlap: Overlap = { counterparts: [], unmergeable: ValueKind.None };
const unchanged = z.unknown();

// An overwrite or a custom check function can assign a new value. Refinements and built-in constraints can't.
function mayReplaceValue(type: z.core.$ZodType): boolean {
    return !!getTypeDef(type).checks?.some(({ _zod: { def } }) =>
        def.check === "overwrite" || def.check === "custom" && !("fn" in def));
}

// Returns the kinds of values that a schema can return for the given kinds of input. Inspects definitions only.
function getOutputKinds(type: z.core.$ZodType, input: number): number {
    if (input === ValueKind.None) return ValueKind.None;
    const def = getTypeDef(type);
    const isPrimitive = def.type === "string" || def.type === "number" || def.type === "date";
    // The replacement for one of these primitives still has the declared type.
    if (!isPrimitive && mayReplaceValue(type)) return ValueKind.Any;
    switch (def.type) {
        case "string":
            return def.coerce ? ValueKind.String : input & ValueKind.String;
        case "template_literal":
            return input & ValueKind.String;
        case "number":
            return def.coerce ? ValueKind.Number : input & ValueKind.Number;
        case "date":
            return def.coerce ? ValueKind.Date : input & ValueKind.Date;
        case "literal":
        case "enum": {
            const values: readonly unknown[] = def.type === "literal" ? def.values : z.core.util.getEnumValues(def.entries);
            if (input === ValueKind.Any) return input;
            return input & values.reduce<number>((kinds, value) => kinds |
                (typeof value === "string" ? ValueKind.String : typeof value === "number" ? ValueKind.Number : 0), 0);
        }
        case "unknown":
        case "any":
        case "custom":
            return input;
        case "optional":
        case "nullable":
        case "default":
        case "readonly":
            return input === ValueKind.Any ? input : getOutputKinds(def.innerType, input);
        case "pipe": // a codec is a pipe with its own transform
            return getOutputKinds(def.out, "transform" in def ? ValueKind.Any : getOutputKinds(def.in, input));
        case "union": {
            let kinds = 0;
            for (const option of def.options) {
                const result = getOutputKinds(option, input);
                kinds |= result;
                // Zod doesn't try the options after one that accepts every such value.
                if (def.inclusive !== false && result === input && isUnconstrainedPrimitive(option)) break;
            }
            return kinds;
        }
        case "intersection":
            return getOutputKinds(def.left, input) & getOutputKinds(def.right, input);
        case "object":
        case "array":
        case "tuple":
        case "record":
        case "null":
        case "undefined":
        case "never":
            return input === ValueKind.Any ? input : ValueKind.None;
    }
    return ValueKind.Any;
}

function haveSameElements<T>(a: readonly T[], b: readonly T[], same = (x: T, y: T) => x === y): boolean {
    return a.length === b.length && a.every((element, i) => same(element, b[i]));
}

function overlapWith(type: z.core.$ZodType, schemas: readonly Counterpart[]): Overlap {
    // A recursive intersection reaches the same schemas again, so keep each one once.
    const counterparts: Counterpart[] = [];
    for (const schema of schemas) {
        const alternatives = [...new Set(schema)];
        if (!counterparts.some(other => haveSameElements(other, alternatives))) counterparts.push(alternatives);
    }
    let unmergeable = 0;
    for (const input of [ValueKind.String, ValueKind.Number]) {
        const own = getOutputKinds(type, input);
        const differs = counterparts.some(alternatives => {
            const other = alternatives.reduce((kinds, option) => kinds | getOutputKinds(option, input), 0);
            // A side that rejects the input fails validation as usual.
            return own && other && !(own & other);
        });
        if (differs) unmergeable |= input;
    }
    return { counterparts, unmergeable };
}

// Either all alternatives are known, or there is nothing to compare with.
function combineAlternatives(parts: Counterpart[][]): Counterpart[] {
    if (parts.length === 1) return parts[0];
    return parts.length && parts.every(part => part.length) ? [parts.flat(2)] : [];
}

// Returns the schemas that supply the parsed result of a property or an element, or of all of them without a key.
// The result is empty where the part is dropped from the output or where its schema isn't statically clear.
function getPartSchemas(type: z.core.$ZodType, key?: string | number): Counterpart[] {
    if (mayReplaceValue(type)) return [];
    const def = getTypeDef(type);
    switch (def.type) {
        case "unknown":
        case "any":
        case "custom":
            return [[unchanged]];
        case "optional":
        case "nullable":
        case "default":
        case "readonly":
            return getPartSchemas(def.innerType, key);
        case "union":
            return combineAlternatives(def.options.map(option => getPartSchemas(option, key)));
        case "intersection":
            return [...getPartSchemas(def.left, key), ...getPartSchemas(def.right, key)];
        case "object": {
            if (key !== undefined && Object.prototype.hasOwnProperty.call(def.shape, key)) return [[def.shape[key]]];
            // Without a catchall, Zod strips the property from this side or rejects it.
            if (!def.catchall || getTypeDef(def.catchall).type === "never") return [];
            return [key === undefined ? [def.catchall, ...Object.values(def.shape)] : [def.catchall]];
        }
        case "record": {
            // A key that a constrained key schema rejects can still belong to the other side.
            const keys = getEnumeratedKeys(def.keyType);
            const included = keys ? key !== undefined && keys.includes(String(key)) :
                getTypeDef(def.keyType).type === "string" && isUnconstrainedPrimitive(def.keyType);
            return included ? [[def.valueType]] : [];
        }
        case "array":
            return [[def.element]];
        case "tuple": {
            const rest = def.rest ? [def.rest] : [];
            const items = typeof key === "number" ? def.items.slice(key, key + 1) : [...def.items, ...rest];
            const alternatives = items.length ? items : rest;
            return alternatives.length ? [alternatives] : [];
        }
    }
    return [];
}

function getEnumeratedKeys(keyType: z.core.$ZodType): string[] | undefined {
    const def = getTypeDef(keyType);
    if (def.checks?.length) return undefined;
    if (def.type === "literal") return def.values.filter(isKeyLiteral).map(String);
    if (def.type === "enum") return z.core.util.getEnumValues(def.entries).map(String);
}

function getPartOverlap(part: z.core.$ZodType, { counterparts }: Overlap, key?: string | number): Overlap {
    return counterparts.length ? overlapWith(part, counterparts.flatMap(alternatives =>
        combineAlternatives(alternatives.map(option => getPartSchemas(option, key))))) : noOverlap;
}

function getRecordValueOverlap({ keyType, valueType }: z.core.$ZodRecordDef, { counterparts }: Overlap): Overlap {
    const keys = getEnumeratedKeys(keyType);
    // Coercion can turn a key into another one, and the other side can own a key that a constrained schema rejects.
    const isPlainKey = isUnconstrainedPrimitive(keyType) && !isCoerced(keyType);
    if (!counterparts.length || !keys && !isPlainKey) return noOverlap;
    return overlapWith(valueType, counterparts.flatMap(alternatives => combineAlternatives(
        alternatives.flatMap(option => (keys ?? [undefined]).map(key => getPartSchemas(option, key))))));
}

// The branches of an intersection parse the same value, so each one is a counterpart of the other.
function getBranchOverlap(branch: z.core.$ZodType, other: z.core.$ZodType, outer: Overlap): Overlap {
    const { counterparts, unmergeable } = overlapWith(branch, [...outer.counterparts, [other]]);
    return { counterparts, unmergeable: unmergeable | outer.unmergeable };
}

// The schema text shows the input of a pipe, but the counterparts see the output of its last stage.
function getPipeInputOverlap({ unmergeable }: Overlap): Overlap {
    return { counterparts: [], unmergeable };
}

// Lists the schemas that supply the emitted type, each with its part of the overlap.
function getInputParts(type: z.core.$ZodType, overlap: Overlap): (readonly [z.core.$ZodType, Overlap])[] {
    const def = getTypeDef(type);
    switch (def.type) {
        case "optional":
        case "nullable":
        case "default":
        case "readonly":
            return [[def.innerType, overlap]];
        case "pipe":
            return [[def.in, getPipeInputOverlap(overlap)]];
        case "union":
            return def.options.map(option => [option, overlap]);
        case "intersection":
            return [[def.left, overlap], [def.right, overlap]];
        case "object":
            return Object.entries(def.shape).map(([key, part]) => [part, getPartOverlap(part, overlap, key)]);
        case "array":
            return [[def.element, getPartOverlap(def.element, overlap)]];
        case "tuple":
            return [
                ...def.items.map((item, i) => [item, getPartOverlap(item, overlap, i)] as const),
                ...(def.rest ? [[def.rest, getPartOverlap(def.rest, overlap)] as const] : []),
            ];
        case "record":
            return [[def.valueType, getRecordValueOverlap(def, overlap)]];
        case "set":
            return [[def.valueType, noOverlap]];
        case "map":
            return [[def.keyType, noOverlap], [def.valueType, noOverlap]];
    }
    return [];
}

// Tells whether an overlap changes the emitted type. Otherwise a named type can keep its name.
function isNarrowed(type: z.core.$ZodType, overlap: Overlap, visited = new Map<z.core.$ZodType, Overlap[]>()): boolean {
    if (!overlap.counterparts.length && !overlap.unmergeable) return false;
    const overlaps = visited.get(type) ?? [];
    if (overlaps.some(({ counterparts, unmergeable }) => unmergeable === overlap.unmergeable &&
        haveSameElements(counterparts, overlap.counterparts, haveSameElements))) return false;
    visited.set(type, [...overlaps, overlap]);
    const def = getTypeDef(type);
    switch (def.type) {
        case "number":
        case "date":
            return !!def.coerce && !!overlap.unmergeable;
        case "any":
        case "custom":
        case "template_literal":
            // `any` would hide the narrower type on the other side.
            return !!overlap.unmergeable || overlap.counterparts.some(alternatives =>
                alternatives.some(option => isNarrowed(option, overlapWith(option, [[type]]), visited)));
    }
    return getInputParts(type, overlap).some(([part, partOverlap]) => isNarrowed(part, partOverlap, visited));
}

function containsType(type: z.core.$ZodType, identities: ReadonlySet<object>, visited = new Set<object>()): boolean {
    return getInputParts(type, noOverlap).some(([part]) => {
        const identity = getTypeIdentity(part);
        if (identities.has(identity)) return true;
        if (visited.has(identity)) return false;
        visited.add(identity);
        return containsType(part, identities, visited);
    });
}

function getCoercedInputs(type: z.core.$ZodType, { unmergeable }: Overlap): string[] {
    const isNumber = getTypeDef(type).type !== "date";
    const inputs: string[] = [];
    if (isNumber && !(unmergeable & ValueKind.Number)) inputs.push("number");
    // Zod also coerces an empty string, booleans and null, but those are not meant as numbers.
    if (!(unmergeable & ValueKind.String)) inputs.push(isNumber ? "`${number}`" : "string");
    // JSON has no Date, so a coerced date is date text or a timestamp.
    if (!isNumber && !(unmergeable & ValueKind.Number)) inputs.push("number");
    return inputs.length ? inputs : [isNumber ? "never" : "Date"];
}

function memoizeByType<T>(compute: (type: z.core.$ZodType) => T) {
    const cache = new Map<z.core.$ZodType, T>();
    return (type: z.core.$ZodType): T => {
        const cached = cache.get(type);
        if (cached !== undefined) return cached;
        const result = compute(type);
        cache.set(type, result);
        return result;
    };
}

function isPartialRecord(def: z.core.$ZodRecordDef): boolean {
    if ("partial" in def && def.partial === true) return true;
    // Older Zod 4 clears the cloned key's values. Don't invoke the lazy getter:
    // it enumerates every prefix of a union, even when we only need its name.
    const values = Object.getOwnPropertyDescriptor(def.keyType._zod, "values");
    return !!values && "value" in values && values.value === undefined;
}

const enum TypePrecedence {
    Union = 0,
    Intersection = 1,
    Object = 2
}

function getTypePrecedence(type: z.ZodType, overlap = noOverlap): TypePrecedence {
    switch (getTypeKind(type)) {
        case "enum":
        case "optional": // emitted as `T | undefined`
        case "nullable": // emitted as `T | null`
        case "union": // covers both z.union() and z.discriminatedUnion() — Zod v4 merged discriminated unions into the regular union type kind ("ZodDiscriminatedUnion" in v3)
            return TypePrecedence.Union;
        case "literal": // a multi-value literal is emitted as a union of its values
            return (type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values.length > 1 ? TypePrecedence.Union : TypePrecedence.Object;
        case "intersection":
            return TypePrecedence.Intersection;
        case "number":
        case "date": // coerced inputs are emitted as unions
            return isCoerced(type) && getCoercedInputs(type, overlap).length > 1 ? TypePrecedence.Union : TypePrecedence.Object;
        case "literal": {
            const values = (type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values;
            return values.length > 1 ? TypePrecedence.Union : TypePrecedence.Object;
        }
        case "optional":
            return TypePrecedence.Union;
        case "pipe":
            return getTypePrecedence((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType, overlap);
        case "default":
            return getTypePrecedence((type._zod.def as z.core.$ZodDefaultDef).innerType as z.ZodType, overlap);
    }
    return TypePrecedence.Object;
}

function isValidPropertyName(name: string): boolean {
    return /^[a-zA-Z_$][0-9a-zA-Z_$]*$/.test(name);
}

// Inspect the input side only. Calling isOptional() can run default factories and transforms.
function getOptionalInput(type: z.ZodType): z.ZodType | undefined {
    switch (getTypeKind(type)) {
        case "optional":
        case "default":
            return type;
        case "readonly":
            return getOptionalInput((type._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType);
        case "pipe":
            return getOptionalInput((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType);
    }
}

// Every line terminator TypeScript recognizes, so no part of a description escapes its `//` comment
const lineTerminator = /\r\n|[\r\n\u2028\u2029]/;

/**
 * Returns the TypeScript source code corresponding to a Zod schema. The schema is supplied as an object where each
 * property provides a name for an associated Zod type. The return value is a string containing the TypeScript source
 * code corresponding to the schema. Each property of the schema object is emitted as a named `interface` or `type`
 * declaration for the associated type and is referenced by that name in the emitted type declarations. Other types
 * are emitted structurally, except that shared record-key expressions can receive aliases to avoid repeated expansion.
 * @param schema A schema object where each property provides a name for an associated Zod type.
 * @returns The TypeScript source code corresponding to the schema.
 */
export function getZodSchemaAsTypeScript(schema: Record<string, z.ZodType>): string {
    let result = "";
    let startOfLine = true;
    let indent = 0;
    const entries = Array.from(Object.entries(schema));
    let namedTypes = new Map<object, string>(entries.map(([name, type]) => [getTypeIdentity(type), name]));
    const expandingTypes = new Set<object>();
    const keyAliases = new Map<string, KeyExpression>();
    let coercedNumberRecordAlias: string | undefined;
    // The bare name is the first choice, so the first retry is RecordInputKey2
    // for a base of RecordInputKey. Only collisions advance this per-render counter.
    let nextAlias = 2;
    const recordKey = memoizeByType(projectRecordKey);
    const missingValue = memoizeByType((type): MissingValue => {
        const result = recordValueOnMissingInput(type);
        // A refinement can invalidate a match, but cannot rescue a rejected input.
        return acceptsMissing(result) && getTypeDef(type).checks?.length ? "unknown" : result;
    });
    for (const [name, type] of entries) {
        if (result) {
            appendNewLine();
        }
        const description = type.description;
        if (description) {
            for (const comment of description.split(lineTerminator)) {
                append(`// ${comment}`);
                appendNewLine();
            }
        }
        if (getTypeKind(type) === "object") {
            append(`interface ${name} `);
            appendObjectType(type as z.ZodObject);
        }
        else {
            append(`type ${name} = `);
            appendTypeDefinition(type);
            append(";");
        }
        appendNewLine();
    }
    for (const [name, expression] of keyAliases) {
        appendNewLine();
        append(`type ${name} = `);
        appendKey(expression, true);
        append(";");
        appendNewLine();
    }
    if (coercedNumberRecordAlias) {
        appendNewLine();
        append(`type ${coercedNumberRecordAlias}<K extends string | number, V> = globalThis.Record<K, V> & { ""?: V };`);
        appendNewLine();
    }
    return result;

    function append(s: string) {
        if (startOfLine) {
            result += "    ".repeat(indent);
            startOfLine = false;
        }
        result += s;
    }

    function appendNewLine() {
        append("\n");
        startOfLine = true;
    }

    function appendType(type: z.ZodType, minPrecedence = 0, overlap = noOverlap) {
        const identity = getTypeIdentity(type);
        const name = namedTypes.get(identity);
        if (!isNarrowed(type, overlap)) overlap = noOverlap;
        // Write a narrowed type out, unless it's recursive and would lead back to a type that is being written.
        if (name && (overlap === noOverlap || expandingTypes.has(identity) || containsType(type, expandingTypes))) {
            append(name);
            return;
        }
        if (expandingTypes.has(identity)) {
            throw new Error("Recursive type reference detected in schema. Register the recursive type by name in the schema object to allow named type reference emission.");
        }
        expandingTypes.add(identity);
        try {
            const parenthesize = getTypePrecedence(type, overlap) < minPrecedence;
            if (parenthesize) append("(");
            appendTypeDefinition(type, overlap);
            if (parenthesize) append(")");
        }
        finally {
            expandingTypes.delete(identity);
        }
    }

    function appendTypeDefinition(type: z.ZodType, overlap = noOverlap) {
        switch (getTypeKind(type)) {
            case "string":
                return append("string");
            case "number":
            case "int":
                return append(isCoerced(type) ? getCoercedInputs(type, overlap).join(" | ") : "number");
            case "boolean":
                return append("boolean");
            case "date":
                return append(isCoerced(type) ? getCoercedInputs(type, overlap).join(" | ") : "Date");
            case "undefined":
                return append("undefined");
            case "null":
                return append("null");
            case "unknown":
                return append("unknown");
            case "array":
                return appendArrayType(type, overlap);
            case "set":
                return appendSetType(type);
            case "map":
                return appendMapType(type);
            case "object":
                return appendObjectType(type, overlap);
            case "union": { // covers both z.union() and z.discriminatedUnion() — Zod v4 merged discriminated unions into the regular union type kind ("ZodDiscriminatedUnion" in v3); both have an `options` array
                const unionDef = type._zod.def as z.core.$ZodDiscriminatedUnionDef | z.core.$ZodUnionDef;
                return appendUnionOrIntersectionTypes(unionDef.options as readonly z.ZodType[], TypePrecedence.Union, () => overlap);
            }
            case "intersection": {
                const { left, right } = type._zod.def as z.core.$ZodIntersectionDef;
                return appendUnionOrIntersectionTypes([left as z.ZodType, right as z.ZodType], TypePrecedence.Intersection,
                    branch => getBranchOverlap(branch, branch === left ? right : left, overlap));
            }
            case "tuple":
                return appendTupleType(type, overlap);
            case "record":
                return appendRecordType(type, overlap);
            case "literal": {
                const litValues = (type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values;
                return append(litValues.map(v => v === undefined ? "undefined" : typeof v === "bigint" ? `${v}n` : JSON.stringify(v)).join(" | "));
            }
            case "enum":
                // A numeric TypeScript enum's entries also hold reverse mappings, and `options` still includes them before
                // Zod 4.6. `_zod.values` leaves them out, but Zod 4.4 clears it on the key schema of a partial record.
                return append(z.core.util.getEnumValues((type._zod.def as z.core.$ZodEnumDef).entries).map(value => JSON.stringify(value)).join(" | ") || "never");
            case "optional":
                return appendUnionOrIntersectionTypes([(type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType, z.undefined()], TypePrecedence.Union, () => overlap);
            case "nullable":
                return appendUnionOrIntersectionTypes([(type._zod.def as z.core.$ZodNullableDef).innerType as z.ZodType, z.null()], TypePrecedence.Union, () => overlap);
            case "readonly":
                return appendReadonlyType(type, overlap);
            case "pipe":
                return appendType((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType, 0, getPipeInputOverlap(overlap));
            case "default":
                return appendType((type._zod.def as z.core.$ZodDefaultDef).innerType as z.ZodType, 0, overlap);
        }
        append(overlap === noOverlap ? "any" : "unknown");
    }

    function appendArrayType(arrayType: z.ZodType, overlap: Overlap) {
        const element = (arrayType._zod.def as z.core.$ZodArrayDef).element as z.ZodType;
        appendType(element, TypePrecedence.Object, getPartOverlap(element, overlap));
        append("[]");
    }

    function appendSetType(setType: z.ZodType) {
        append("globalThis.Set<");
        appendType((setType._zod.def as z.core.$ZodSetDef).valueType as z.ZodType);
        append(">");
    }

    function appendMapType(mapType: z.ZodType) {
        const mapDef = mapType._zod.def as z.core.$ZodMapDef;
        append("globalThis.Map<");
        appendType(mapDef.keyType as z.ZodType);
        append(", ");
        appendType(mapDef.valueType as z.ZodType);
        append(">");
    }

    function appendObjectType(objectType: z.ZodType, overlap = noOverlap) {
        append("{");
        appendNewLine();
        indent++;
        for (let [name, type] of Object.entries((objectType._zod.def as z.core.$ZodObjectDef).shape) as [string, z.ZodType][]) {
            const propertyName = isValidPropertyName(name) ? name : JSON.stringify(name);
            const optionalInput = getOptionalInput(type);
            let inlineComment: string | undefined;
            if (optionalInput) {
                const wrapperDescription = type.description ?? optionalInput.description;
                if (wrapperDescription) {
                    for (const line of wrapperDescription.split(lineTerminator)) {
                        append(`// ${line}`);
                        appendNewLine();
                    }
                }
                append(propertyName);
                append("?");
                if (getTypeKind(type) === "optional") {
                    type = (type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType;
                }
            } else {
                const lines = type.description?.split(lineTerminator);
                if (lines && lines.length > 1) {
                    // A line comment can't span lines, so a multi-line description goes above the field
                    for (const line of lines) {
                        append(`// ${line}`);
                        appendNewLine();
                    }
                }
                else {
                    inlineComment = type.description;
                }
                append(propertyName);
            }
            append(": ");
            appendType(type, 0, getPartOverlap(type, overlap, name));
            append(";");
            if (inlineComment) append(` // ${inlineComment}`);
            appendNewLine();
        }
        indent--;
        append("}");
    }

    function appendUnionOrIntersectionTypes(types: readonly z.ZodType[], minPrecedence: TypePrecedence, getOverlap: (type: z.ZodType) => Overlap) {
        let first = true;
        for (const type of types) {
            if (!first) append(minPrecedence === TypePrecedence.Intersection ? " & " : " | ");
            appendType(type, minPrecedence, getOverlap(type));
            first = false;
        }
    }

    function appendTupleType(tupleType: z.ZodType, overlap: Overlap) {
        append("[");
        let first = true;
        const tupleDef = tupleType._zod.def as z.core.$ZodTupleDef;
        for (const [i, type] of (tupleDef.items as z.ZodType[]).entries()) {
            if (!first) append(", ");
            if (getTypeKind(type) === "optional") {
                appendType((type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType, TypePrecedence.Object, getPartOverlap(type, overlap, i));
                append("?");
            }
            else {
                appendType(type, 0, getPartOverlap(type, overlap, i));
            }
            first = false;
        }
        const rest = tupleDef.rest;
        if (rest) {
            if (!first) append(", ");
            append("...");
            appendType(rest as z.ZodType, TypePrecedence.Object, getPartOverlap(rest, overlap));
            append("[]");
        }
        append("]");
    }

    // For an absent enumerated key, Zod parses the value undefined. This is
    // different from omitting an object property, notably for exactOptional.
    function recordValueOnMissingInput(type: z.core.$ZodType): MissingValue {
        const def = getTypeDef(type);
        switch (def.type) {
            case "optional": {
                const inner = missingValue(def.innerType);
                // An outer optional wrapper can preserve a default supplied by its inner schema.
                return inner === "defaulted" || type._zod.traits.has("$ZodExactOptional") ? inner : "undefined";
            }
            case "undefined": case "void": case "unknown": case "any": return "undefined";
            case "default": return "defaulted";
            case "prefault":
                // Unlike a default, a prefault must still pass the inner checks.
                return isUnconstrainedPrimitive(def.innerType) ? "defaulted" : "unknown";
            case "catch": case "transform": return "handled";
            case "custom": case "lazy": return "unknown";
            case "string": case "boolean":
                // Coercion produces "undefined" or false, but a subsequent check can reject it.
                if (!def.coerce) return "rejected";
                return isUnconstrainedPrimitive(type) ? "handled" : "unknown";
            case "nullable": case "readonly": return missingValue(def.innerType);
            case "literal": return def.values.includes(undefined) ? "undefined" : "rejected";
            case "pipe": {
                // Follow undefined into the next stage, but never evaluate a factory or transform.
                const input = missingValue(def.in);
                if (!acceptsMissing(input)) return input;
                if (input === "undefined") return missingValue(def.out);
                const target = getTypeDef(def.out);
                if ((target.type === "any" || target.type === "unknown") && !target.checks?.length) return input;
                // A replacement is not proof that a downstream literal or refinement will accept it.
                const source = getTypeDef(def.in);
                const supplied = source.type === "default" || source.type === "prefault" ? getTypeDef(source.innerType) : source;
                return supplied.type === target.type && isUnconstrainedPrimitive(def.out) ? input : "unknown";
            }
            case "union": {
                let uncertain = false;
                let match: MissingValue = "rejected";
                for (const option of def.options) {
                    const result = missingValue(option);
                    if (result === "rejected") continue;
                    if (result === "unknown") {
                        uncertain = true;
                        continue;
                    }
                    // A fallback guarantees acceptance, but an earlier branch may
                    // supply a different value to the next stage of a pipe.
                    if (def.inclusive !== false) return uncertain ? "handled" : result;
                    if (match !== "rejected") return "rejected";
                    match = result;
                }
                // An exclusive union needs one match and no other possible matches.
                return uncertain ? "unknown" : match;
            }
            case "intersection": {
                const left = missingValue(def.left), right = missingValue(def.right);
                if (left === "rejected" || right === "rejected") return "rejected";
                if (left === "unknown" || right === "unknown") return "unknown";
                return left === right ? left : "handled";
            }
            default: return "rejected";
        }
    }

    function projectRecordKey(type: z.core.$ZodType): RecordKey {
        const key = keyInput(type);
        const name = namedTypes.get(getTypeIdentity(type));
        if (!name || key.expression === "never") return key;
        if (key.reference !== "inline") {
            return { ...key, expression: key.reference === "narrow" ? `${name} & (string | number | symbol)` : name };
        }
        if (typeof key.expression === "string") return key;
        // The original name describes a different type. Give a compound projection
        // its own name so alternating unions and intersections can't duplicate it.
        return { ...key, expression: addKeyAlias(`${name}InputKey`, key.expression) };
    }

    function availableAlias(base: string): string {
        let alias = base;
        // Generated aliases and user-supplied type names share a namespace.
        while (Object.prototype.hasOwnProperty.call(schema, alias) || keyAliases.has(alias) || alias === coercedNumberRecordAlias) {
            alias = `${base}${nextAlias++}`;
        }
        return alias;
    }

    function addKeyAlias(base: string, expression: KeyExpression): string {
        const alias = availableAlias(base);
        keyAliases.set(alias, expression);
        return alias;
    }

    function keyInput(type: z.core.$ZodType): RecordKey {
        const def = getTypeDef(type);
        switch (def.type) {
            // A transform from "raw" to "canonical" still expects "raw" in the JSON.
            case "pipe": return recordKey(def.in);
            case "readonly": return recordKey(def.innerType);
            case "default": case "prefault": case "nonoptional":
                return { ...recordKey(def.innerType), reference: "inline" };
            case "optional": case "nullable": {
                const key = recordKey(def.innerType);
                return { ...key, reference: key.reference ?? "narrow" };
            }
            case "string":
                return def.coerce ? { expression: "string | number", reference: "inline" } : { expression: "string" };
            case "number":
                return def.coerce ? { expression: "number | `${number}`", reference: "inline" } : { expression: "number" };
            case "boolean": case "bigint": case "date":
                return { expression: def.coerce ? "string | number" : "never", reference: "inline" };
            case "null": case "undefined":
                return { expression: "never", enumerated: true, reference: "narrow" };
            case "literal": case "enum": {
                const values = def.type === "literal" ? def.values : z.core.util.getEnumValues(def.entries);
                const keys = values.filter(isKeyLiteral);
                return {
                    expression: keys.map(v => JSON.stringify(v)).join(" | ") || "never",
                    enumerated: true, hasLiterals: keys.length > 0,
                    ...(keys.length === 1 && { literal: keys[0] }),
                    ...(keys.length !== values.length && { reference: "narrow" }),
                    ...(def.type === "enum" && Object.keys(def.entries).length !== keys.length && { reference: "inline" }),
                };
            }
            case "union": case "intersection": {
                const union = def.type === "union";
                const parts = union ? def.options.map(recordKey) : [recordKey(def.left), recordKey(def.right)];
                const terms = [...new Set(parts.map(p => p.expression).filter(t => t !== "never"))];
                const reference = parts.some(p => p.reference === "inline") ? "inline" :
                    parts.some(p => p.reference === "narrow") ? "narrow" : undefined;
                const common: Omit<RecordKey, "expression"> = {
                    enumerated: union && parts.every(p => p.enumerated),
                    hasLiterals: parts.some(p => p.hasLiterals),
                    mayBeEmpty: parts.some(p => p.mayBeEmpty),
                    ...(reference && { reference }),
                };
                if (!union) {
                    // A union can discard a branch with no keys. An intersection
                    // needs a key that satisfies both branches.
                    const [left, right] = parts;
                    const a = left.expression, b = right.expression;
                    if (a === "never" || b === "never" || (a === "string" && b === "number") ||
                        (a === "number" && b === "string") ||
                        (left.literal !== undefined && right.literal !== undefined && left.literal !== right.literal)) {
                        return { expression: "never", reference: "inline" };
                    }
                    if (b === "string | number" || (left.literal !== undefined && typeof left.literal === b)) {
                        return { ...common, expression: a };
                    }
                    if (a === "string | number" || (right.literal !== undefined && typeof right.literal === a)) {
                        return { ...common, expression: b };
                    }
                }
                if (terms.length < 2) return { ...common, expression: terms[0] ?? "never" };
                // Count graph edges, not paths. On the second use both parents
                // will print a reference, even when they use different operators.
                for (const term of terms) {
                    if (typeof term !== "string" && ++term.references === 2) {
                        term.alias = addKeyAlias("RecordInputKey", term);
                    }
                }
                return {
                    ...common,
                    expression: { operator: union ? " | " : " & ", terms, references: 0 },
                    mayBeEmpty: !union || !!common.mayBeEmpty,
                };
            }
            case "symbol": case "never": case "void": case "nan":
            case "object": case "array": case "tuple": case "set": case "map": case "record":
            case "function": case "file":
                return { expression: "never", reference: "inline" };
            default:
                // Zod can retry a numeric JSON property name as a number.
                return { expression: "string | number", reference: "inline" };
        }
    }

    function appendKey(expression: KeyExpression, declaring = false): void {
        if (typeof expression === "string") return append(expression);
        // Expand the expression in its own declaration to avoid a self-reference.
        if (!declaring && expression.alias) return append(expression.alias);
        const { operator, terms } = expression;
        terms.forEach((term, i) => {
            if (i) append(operator);
            if (operator === " & ") append("(");
            appendKey(term);
            if (operator === " & ") append(")");
        });
    }

    function appendRecordType(recordType: z.ZodType, overlap: Overlap) {
        const def = recordType._zod.def as z.core.$ZodRecordDef;
        const { keyType, valueType } = def;
        const key = recordKey(keyType);
        // Record<never, V> would also allow objects with arbitrary properties.
        if (key.expression === "never") return append("Record<string, never>");
        const partial = key.hasLiterals && (!key.enumerated || isPartialRecord(def) || acceptsMissing(missingValue(valueType)));
        if (key.mayBeEmpty) {
            // Let TypeScript decide whether a more complex intersection reduces
            // to never, rather than expanding every possible key here.
            append("([");
            appendKey(key.expression);
            append("] extends [never] ? Record<string, never> : ");
        }
        if (partial) append("globalThis.Partial<");
        // For a present property name these wrappers preserve the input.
        // Inspect the definitions only, without evaluating a default factory.
        let inputKey: z.core.$ZodType = keyType;
        let keyDef = getTypeDef(inputKey);
        while ((keyDef.type === "readonly" || keyDef.type === "default") && !keyDef.checks?.length) {
            inputKey = keyDef.innerType;
            keyDef = getTypeDef(inputKey);
        }
        // Blank input coerces to zero. Keep only that extra property optional;
        // the ordinary projected key and the value type are each emitted once.
        const record = keyDef.type === "number" && keyDef.coerce && isUnconstrainedPrimitive(inputKey)
            ? (coercedNumberRecordAlias ??= availableAlias("TypeChatCoercedNumberRecord"))
            : "Record";
        append(record + "<");
        appendKey(key.expression);
        append(", ");
        appendType(valueType as z.ZodType, 0, getRecordValueOverlap(def, overlap));
        append(">");
        if (partial) append(">");
        if (key.mayBeEmpty) append(")");
    }

    function appendReadonlyType(readonlyType: z.ZodType, overlap: Overlap) {
        append("Readonly<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType, 0, overlap);
        append(">");
    }
}
