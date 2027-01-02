import { z } from "zod";
import { success, error } from '../result.js';
import { TypeChatJsonValidator } from '../typechat.js';

/**
 * Returns a JSON validator for a given Zod schema. The schema is supplied as an object where each property provides
 * a name for an associated Zod type. The `validate` method of the returned object validates a JSON object against the
 * supplied schema, the `getSchemaText` method obtains the TypeScript source text representation of the schema, and
 * the `getTypeName` method obtains the name of the given target type in the schema. `getSchemaText` throws
 * if a top-level schema name cannot be used as a TypeScript type name.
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

function getTypePrecedence(type: z.ZodType): TypePrecedence {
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
        case "literal": {
            const values = (type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values;
            return values.length > 1 ? TypePrecedence.Union : TypePrecedence.Object;
        }
        case "optional":
            return TypePrecedence.Union;
        case "pipe":
            return getTypePrecedence((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType);
        case "default":
            return getTypePrecedence((type._zod.def as z.core.$ZodDefaultDef).innerType as z.ZodType);
    }
    return TypePrecedence.Object;
}

function isValidPropertyName(name: string): boolean {
    return /^[a-zA-Z_$][0-9a-zA-Z_$]*$/.test(name);
}

// Unlike property names, declaration names cannot be quoted. They must also work
// as bare type references, where TypeScript interprets words like `keyof` as operators.
const typeNamePattern = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;
const reservedTypeNames = new Set([
    "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
    "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import",
    "in", "instanceof", "interface", "let", "new", "null", "package", "private", "protected", "public", "return",
    "static", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
    "any", "bigint", "boolean", "infer", "intrinsic", "keyof", "never", "number", "object", "readonly", "string",
    "symbol", "undefined", "unique", "unknown"
]);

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
 * @throws If a top-level schema name cannot be used as a TypeScript type name.
 */
export function getZodSchemaAsTypeScript(schema: Record<string, z.ZodType>): string {
    let result = "";
    let startOfLine = true;
    let indent = 0;
    const entries = Object.entries(schema);
    const schemaNames = new Set<string>();
    const namedTypes = new Map<object, string>();
    for (const [name, type] of entries) {
        if (!typeNamePattern.test(name) || reservedTypeNames.has(name)) {
            throw new Error(`Invalid TypeScript type name ${JSON.stringify(name)} in Zod schema.`);
        }
        schemaNames.add(name);
        namedTypes.set(getTypeIdentity(type), name);
    }
    const expandingTypes = new Set<object>();
    const generatedAliases = new Set<string>();
    const keyAliases = new Map<string, KeyExpression>();
    let coercedNumberRecordAlias: string | undefined;
    let stringRecordAlias: string | undefined;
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
    if (stringRecordAlias) {
        // Union contextual typing can otherwise use Object's method type alone
        // for an own entry such as { toString: 1 }. Emit the value type once.
        appendNewLine();
        append(`type ${stringRecordAlias}<V, Supplied extends string = never, Checked extends string = never> = `);
        append("(globalThis.Record<string, V> & { [K in keyof globalThis.Object]?: V | globalThis.Object[K] })");
        append(" | ([Supplied] extends [never] ? never : { [K in Supplied | Checked]?: K extends Supplied ? unknown : V });");
        appendNewLine();
    }
    return result;

    function builtInType(name: string): string {
        return schemaNames.has(name) ? `globalThis.${name}` : name;
    }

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

    function appendType(type: z.ZodType, minPrecedence = 0) {
        const identity = getTypeIdentity(type);
        const name = namedTypes.get(identity);
        if (name) {
            append(name);
            return;
        }
        if (expandingTypes.has(identity)) {
            throw new Error("Recursive type reference detected in schema. Register the recursive type by name in the schema object to allow named type reference emission.");
        }
        expandingTypes.add(identity);
        try {
            const parenthesize = getTypePrecedence(type) < minPrecedence;
            if (parenthesize) append("(");
            appendTypeDefinition(type);
            if (parenthesize) append(")");
        }
        finally {
            expandingTypes.delete(identity);
        }
    }

    function appendTypeDefinition(type: z.ZodType) {
        switch (getTypeKind(type)) {
            case "string":
                return append("string");
            case "number":
            case "int":
                return append("number");
            case "boolean":
                return append("boolean");
            case "date":
                return append(builtInType("Date"));
            case "undefined":
                return append("undefined");
            case "null":
                return append("null");
            case "unknown":
                return append("unknown");
            case "array":
                return appendArrayType(type);
            case "set":
                return appendSetType(type);
            case "map":
                return appendMapType(type);
            case "object":
                return appendObjectType(type);
            case "union": { // covers both z.union() and z.discriminatedUnion() — Zod v4 merged discriminated unions into the regular union type kind ("ZodDiscriminatedUnion" in v3); both have an `options` array
                const unionDef = type._zod.def as z.core.$ZodDiscriminatedUnionDef | z.core.$ZodUnionDef;
                return appendUnionOrIntersectionTypes(unionDef.options as readonly z.ZodType[], TypePrecedence.Union);
            }
            case "intersection": {
                const intersectionDef = type._zod.def as z.core.$ZodIntersectionDef;
                return appendUnionOrIntersectionTypes([intersectionDef.left as z.ZodType, intersectionDef.right as z.ZodType], TypePrecedence.Intersection);
            }
            case "tuple":
                return appendTupleType(type);
            case "record":
                return appendRecordType(type);
            case "literal": {
                const litValues = (type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values;
                return append(litValues.map(v => v === undefined ? "undefined" : typeof v === "bigint" ? `${v}n` : JSON.stringify(v)).join(" | "));
            }
            case "enum":
                // A numeric TypeScript enum's entries also hold reverse mappings, and `options` still includes them before
                // Zod 4.6. `_zod.values` leaves them out, but Zod 4.4 clears it on the key schema of a partial record.
                return append(z.core.util.getEnumValues((type._zod.def as z.core.$ZodEnumDef).entries).map(value => JSON.stringify(value)).join(" | ") || "never");
            case "optional":
                return appendUnionOrIntersectionTypes([(type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType, z.undefined()], TypePrecedence.Union);
            case "nullable":
                return appendUnionOrIntersectionTypes([(type._zod.def as z.core.$ZodNullableDef).innerType as z.ZodType, z.null()], TypePrecedence.Union);
            case "readonly":
                return appendReadonlyType(type);
            case "pipe":
                return appendType((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType);
            case "default":
                return appendType((type._zod.def as z.core.$ZodDefaultDef).innerType as z.ZodType);
        }
        append("any");
    }

    function appendArrayType(arrayType: z.ZodType) {
        appendType((arrayType._zod.def as z.core.$ZodArrayDef).element as z.ZodType, TypePrecedence.Object);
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

    function appendObjectType(objectType: z.ZodType) {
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
            appendType(type);
            append(";");
            if (inlineComment) append(` // ${inlineComment}`);
            appendNewLine();
        }
        indent--;
        append("}");
    }

    function appendUnionOrIntersectionTypes(types: readonly z.ZodType[], minPrecedence: TypePrecedence) {
        if (minPrecedence === TypePrecedence.Intersection) {
            appendIntersectionSide(types[0], types[1]);
            append(" & ");
            return appendIntersectionSide(types[1], types[0]);
        }
        types.forEach((type, index) => {
            if (index) append(" | ");
            appendType(type, minPrecedence);
        });
    }

    function appendTupleType(tupleType: z.ZodType) {
        append("[");
        let first = true;
        const tupleDef = tupleType._zod.def as z.core.$ZodTupleDef;
        for (let type of tupleDef.items as z.ZodType[]) {
            if (!first) append(", ");
            if (getTypeKind(type) === "optional") {
                appendType((type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType, TypePrecedence.Object);
                append("?");
            }
            else {
                appendType(type);
            }
            first = false;
        }
        const rest = tupleDef.rest;
        if (rest) {
            if (!first) append(", ");
            append("...");
            appendType(rest as z.ZodType, TypePrecedence.Object);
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
        while (schemaNames.has(alias) || generatedAliases.has(alias)) {
            alias = `${base}${nextAlias++}`;
        }
        generatedAliases.add(alias);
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

    function appendRecordType(recordType: z.ZodType) {
        const def = recordType._zod.def as z.core.$ZodRecordDef;
        if (appendExclusiveStringRecord(def)) return;
        const { keyType, valueType } = def;
        const key = recordKey(keyType);
        const recordName = builtInType("Record");
        const emptyRecord = `${recordName}<string, never>`;
        // Record<never, V> would also allow objects with arbitrary properties.
        if (key.expression === "never") return append(emptyRecord);
        const partial = key.hasLiterals && (!key.enumerated || isPartialRecord(def) || acceptsMissing(missingValue(valueType)));
        if (key.mayBeEmpty) {
            // Let TypeScript decide whether a more complex intersection reduces
            // to never, rather than expanding every possible key here.
            append("([");
            appendKey(key.expression);
            append(`] extends [never] ? ${emptyRecord} : `);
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
            : recordName;
        append(record + "<");
        appendKey(key.expression);
        append(", ");
        appendType(valueType as z.ZodType);
        append(">");
        if (partial) append(">");
        if (key.mayBeEmpty) append(")");
    }

    // An omitted own key can still be an inherited method, both for a forbidden
    // key and for an optional entry whose declared value is not a function.
    function appendOptionalMethodKeys(names: string[], value?: z.ZodType) {
        let param = "K";
        while (Object.prototype.hasOwnProperty.call(schema, param)) param += "_";
        append(`{ [${param} in ${names.map(name => JSON.stringify(name)).join(" | ")}]?: `);
        if (value) {
            appendType(value);
            append(" | ");
        }
        // Inherited valueOf must return an object, while an explicit value
        // still uses the record's own value schema.
        const guard = names.includes("valueOf") ? `${param} extends "valueOf" ? () => object : ` : "";
        append(`(${guard}${param} extends keyof globalThis.Object ? globalThis.Object[${param}] : never) }`);
    }

    function appendExcludedKeys(names: string[]) {
        if (!names.length) return;
        append(" & ");
        if (names.some(name => name in Object.prototype)) {
            appendOptionalMethodKeys(names);
        }
        else {
            append("{ ");
            for (const name of names) append(`${JSON.stringify(name)}?: never; `);
            append("}");
        }
    }

    function appendIntersectionSide(type: z.core.$ZodType, other: z.core.$ZodType) {
        const def = getTypeDef(type);
        const sibling = getTypeDef(other);
        // Starting in Zod 4.5 an object can supply a key rejected by a record
        // on the other side. This applies even if the record has a named alias.
        if (def.type === "record" && sibling.type === "object" && type._zod.version.minor >= 5 &&
            appendExclusiveStringRecord(def, sibling, namedTypes.get(getTypeIdentity(type)))) return;
        appendType(type as z.ZodType, TypePrecedence.Intersection);
    }

    // Only infer overlap when every branch has a statically known set of string inputs.
    // Parsing candidate keys here could run user refinements or transforms.
    function appendExclusiveStringRecord(
        record: z.core.$ZodRecordDef, sibling?: z.core.$ZodObjectDef, name?: string
    ): boolean {
        const key = record.keyType._zod.def as z.core.$ZodUnionDef;
        if (key.type !== "union" || key.inclusive !== false || key.checks?.length || record.mode === "loose") {
            return false;
        }
        let strings = 0;
        const counts = new Map<string, number>();
        for (const option of key.options) {
            const def = getTypeDef(option);
            // A coercing string can also match Zod's numeric retry of a JSON key.
            if (def.checks?.length || (def.type === "string" && def.coerce)) return false;
            if (def.type === "string" && !("format" in def) && !("check" in def)) {
                strings++;
            }
            else if ((def.type === "literal" || def.type === "enum") && option._zod.values) {
                for (const value of option._zod.values) {
                    if (typeof value !== "string") return false;
                    counts.set(value, (counts.get(value) ?? 0) + 1);
                }
            }
            else return false;
        }

        const suppliedBySibling = (key: string) => sibling && Object.prototype.hasOwnProperty.call(sibling.shape, key);
        if (strings === 1) {
            // The open record skips this own entry before checking the XOR.
            counts.delete("__proto__");
            // An ordinary object strips unknown keys. A strict sibling still
            // reports them, so only declared keys can be reconciled there.
            const stripped = sibling && !sibling.catchall;
            const excluded = [...counts.keys()].filter(key => !stripped && !suppliedBySibling(key));
            if (sibling && excluded.length === counts.size) return false;
            stringRecordAlias ??= availableAlias(`${entries[0][0]}StringRecord`);
            // A string index cannot omit a literal. For a different sibling
            // schema, also allow its keys as a finite alternative. The sibling
            // checks their values, while the index checks other literal entries.
            const supplied = sibling && [...counts.keys()].filter(key => {
                if (!suppliedBySibling(key)) return stripped;
                const field = sibling.shape[key];
                // An equivalent primitive still fits the index, even when built
                // separately. Keep the index mandatory for indirect assignments.
                return field !== record.valueType && !(isUnconstrainedPrimitive(field) &&
                    isUnconstrainedPrimitive(record.valueType) && getTypeDef(field).type === getTypeDef(record.valueType).type);
            });
            append(`(${stringRecordAlias}<`);
            // Re-expanding an anonymous value can recurse back through this intersection.
            if (name) append(`${name}[string]`);
            else {
                appendType(record.valueType as z.ZodType);
                if (acceptsMissing(missingValue(record.valueType))) append(" | undefined");
            }
            if (sibling && supplied?.length) {
                // A sibling property is exempt from the index only if the XOR
                // rejected its key. All other named properties still need V.
                const checked = Object.keys(sibling.shape).filter(name => !counts.has(name));
                append(", " + supplied.map(name => JSON.stringify(name)).join(" | "));
                if (checked.length) append(", " + checked.map(name => JSON.stringify(name)).join(" | "));
            }
            append(">");
            appendExcludedKeys(excluded);
            append(")");
        }
        else if (strings > 1) {
            // No key can match exactly one branch. The object checks its own keys.
            append(sibling ? "object" : "(globalThis.Record<string, never> | { __proto__: unknown })");
        }
        else {
            // Since Zod 4.5 an exhaustive record skips __proto__ before
            // running the key schema, so it cannot cause an XOR conflict.
            const partial = isPartialRecord(record);
            // Partial records ignore this input even if it isn't a declared key.
            const skippedPrototype = (partial || record.keyType._zod.version.minor >= 5) && counts.delete("__proto__");
            let reconciled = false;
            for (const [key, count] of counts) {
                if (count > 1 && suppliedBySibling(key)) {
                    counts.delete(key);
                    reconciled = true;
                }
            }
            if (partial && sibling && name) {
                // Reuse the named value even if an intersection changes the key set.
                if (!reconciled) return false;
                const supplied = Object.keys(sibling.shape).filter(key => !counts.has(key));
                append(`globalThis.Omit<${name}, ${supplied.map(key => JSON.stringify(key)).join(" | ")}>`);
                return true;
            }
            const unique = [...counts.keys()].filter(key => counts.get(key) === 1);
            // Zod checks every declared key in an exhaustive record, even if
            // absent. One overlapping key therefore makes the record impossible.
            if (!partial && unique.length !== counts.size) {
                append("never");
                return true;
            }
            if (!partial && !skippedPrototype && !reconciled) return false;

            // Strings and arrays are iterable. Numbers can share methods such as
            // toFixed. Keep ordinary partial records weak so unrelated variables
            // still need at least one property in common.
            append("({ [globalThis.Symbol.iterator]?: never; __proto__?: unknown }");
            const inherited = [...counts.keys()].some(name => name in Object.prototype);
            if (unique.includes("valueOf")) {
                // For any/unknown the field type alone cannot exclude primitive methods.
                if (!isUnconstrainedPrimitive(record.valueType)) append(" & object");
            }
            else if (inherited) {
                // A primitive's valueOf returns a primitive. Keep this guard
                // optional to preserve the weak type check for unrelated objects.
                append(" & { valueOf?: () => object }");
            }
            if (unique.length) {
                append(" & ");
                if (!inherited && unique.some(name => name in Number.prototype)) {
                    // Reject a numeric input by excluding an undeclared Number
                    // method, keeping the weak type check for indirect assignments.
                    const absent = ["toFixed", "toExponential", "toPrecision"].find(name => !counts.has(name));
                    append(absent ? `{ ${absent}?: never } & ` : "object & ");
                }
                const optional = partial || acceptsMissing(missingValue(record.valueType));
                if (optional && unique.some(name => name in Object.prototype)) {
                    appendOptionalMethodKeys(unique, record.valueType as z.ZodType);
                }
                else {
                    if (optional) append("globalThis.Partial<");
                    append(`globalThis.Record<${unique.map(name => JSON.stringify(name)).join(" | ")}, `);
                    appendType(record.valueType as z.ZodType);
                    append(optional ? ">>" : ">");
                }
            }
            // Excess property checks alone don't cover assignments through variables.
            if (partial) appendExcludedKeys([...counts.keys()].filter(name => counts.get(name) !== 1));
            append(")");
        }
        return true;
    }

    function appendReadonlyType(readonlyType: z.ZodType) {
        append(builtInType("Readonly") + "<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType);
        append(">");
    }
}
