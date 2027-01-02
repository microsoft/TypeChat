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

// Built-in guards can have different identities across checks and ESM/CJS
// builds. Compare against the installed implementation without executing it.
const lengthGuard = z.minLength(0)._zod.def.when;

function hasCustomLengthGuard(when: typeof lengthGuard) {
    return when && when !== lengthGuard && (!lengthGuard ||
        Function.prototype.toString.call(when) !== Function.prototype.toString.call(lengthGuard));
}

// Both direct coercion and a later string stage see the same nine characters.
function checkCoercedString(checks: NonNullable<z.core.$ZodStringDef["checks"]>): MissingValue {
    const length = String(undefined).length;
    let uncertain = false;
    for (const check of checks) {
        // A refinement can reject but cannot replace the string. Keep
        // looking for a decisive length failure without invoking it.
        const rule = (check as z.core.$ZodChecks)._zod.def;
        if ("type" in rule && rule.type === "custom") {
            uncertain = true;
            continue;
        }
        if ((rule.check === "min_length" || rule.check === "max_length" || rule.check === "length_equals") &&
            hasCustomLengthGuard(rule.when)) {
            uncertain = true;
            continue;
        }
        switch (rule.check) {
            case "min_length": if (length < rule.minimum) return "rejected"; break;
            case "max_length": if (length > rule.maximum) return "rejected"; break;
            case "length_equals": if (length !== rule.length) return "rejected"; break;
            // A format can reject the input but never replaces it.
            case "string_format": uncertain = true; break;
            // An overwrite can change the length seen by subsequent checks.
            default: return "unknown";
        }
    }
    return uncertain ? "unknown" : "coercedString";
}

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
type KeyCoverage = "index" | "literal" | "pattern" | undefined;
interface RecordKey {
    expression: KeyExpression;
    // Reuse a declared name by default. "narrow" removes non-key members from
    // that type; "inline" uses the projected input instead of the declaration.
    reference?: "narrow" | "inline";
    literal?: string | number;
    // A union like "a" | number contains a literal, but Zod does not enumerate
    // its keys to check for missing values.
    hasLiterals?: boolean;
    // Track coverage by domain, even when expression refers to a named type.
    stringKeys?: KeyCoverage;
    numberKeys?: KeyCoverage;
    enumerated?: boolean;
    mayBeEmpty?: boolean;
}

// Only a proven rejection lets a union skip a branch. An unknown result may
// still win the union, even though it cannot justify omitting a key on its own.
type MissingValue = "rejected" | "unknown" | "undefined" | "coercedString" | "coercedBoolean" | "defaulted" | "handled";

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
    let mixedRecordAlias: string | undefined;
    let coercedNumberRecordAlias: string | undefined;
    // The bare name is the first choice, so the first retry is RecordInputKey2
    // for a base of RecordInputKey. Only collisions advance this per-render counter.
    let nextAlias = 2;
    const allKeys: RecordKey = {
        expression: "string | number", stringKeys: "index", numberKeys: "index", reference: "inline",
    };
    const recordKey = memoizeByType(projectRecordKey);
    const missingValue = memoizeByType((type): MissingValue => {
        const def = getTypeDef(type);
        // Resolve built-in length checks before a union picks a fallback. A failed
        // coercion branch can leave undefined unchanged for an intersection.
        if (def.type === "string" && def.coerce && def.checks?.length && !("format" in def)) {
            return checkCoercedString(def.checks);
        }
        const result = recordValueOnMissingInput(type);
        // A refinement can invalidate a match, but cannot rescue a rejected input.
        return acceptsMissing(result) && def.checks?.length ? "unknown" : result;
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
    if (mixedRecordAlias) {
        appendNewLine();
        append(`type ${mixedRecordAlias}<K extends string | number, V> = globalThis.Partial<globalThis.Record<K, V>>`);
        // Extract the numeric string pattern separately: string would absorb it
        // in the first union, and a number index alone does not cover "01".
        append(" & globalThis.Record<globalThis.Extract<string | number, K> | globalThis.Extract<`${number}`, K>, V>;");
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
        let first = true;
        for (const type of types) {
            if (!first) append(minPrecedence === TypePrecedence.Intersection ? " & " : " | ");
            appendType(type, minPrecedence);
            first = false;
        }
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
            case "catch": {
                // When the inner parse succeeds, the fallback never sees the input.
                const inner = missingValue(def.innerType);
                return acceptsMissing(inner) ? inner : "handled";
            }
            case "transform": return "handled";
            case "custom": case "lazy": return "unknown";
            case "string": case "boolean":
                // Coercion produces "undefined" or false, but a subsequent check can reject it.
                if (!def.coerce) return "rejected";
                if (!isUnconstrainedPrimitive(type)) return "unknown";
                return def.type === "string" ? "coercedString" : "coercedBoolean";
            case "nullable": case "readonly": return missingValue(def.innerType);
            case "literal": return def.values.includes(undefined) ? "undefined" : "rejected";
            case "pipe": {
                // Follow undefined into the next stage, but never evaluate a factory or transform.
                const input = missingValue(def.in);
                if (!acceptsMissing(input)) return input;
                if (input === "undefined") return missingValue(def.out);
                let destination = def.out;
                let target = getTypeDef(destination);
                // The known replacements "undefined" and false are neither null nor
                // undefined. Unchecked wrappers pass them on to the inner schema.
                if (input === "coercedString" || input === "coercedBoolean") {
                    while (!target.checks?.length &&
                        (target.type === "readonly" || target.type === "nullable" || target.type === "optional")) {
                        destination = target.innerType;
                        target = getTypeDef(destination);
                    }
                }
                if ((target.type === "any" || target.type === "unknown") && !target.checks?.length) return input;
                if (input === "coercedString" && target.type === "string" && !("format" in target) && !("check" in target)) {
                    return checkCoercedString(target.checks ?? []);
                }
                if (input === "coercedBoolean" && target.type === "boolean" && isUnconstrainedPrimitive(destination)) return input;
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
                // Both sides must return the same value. A factory, catch or
                // transform can return different values even for the same schema.
                if (left === right && (left === "undefined" || left === "coercedString" || left === "coercedBoolean")) {
                    return left;
                }
                return "unknown";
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
                return def.coerce ? allKeys : { expression: "string", stringKeys: "index" };
            case "number":
                return def.coerce
                    ? { expression: "number | `${number}`", numberKeys: "index", stringKeys: "pattern", reference: "inline" }
                    : { expression: "number", numberKeys: "index" };
            case "boolean": case "bigint": case "date":
                return def.coerce ? allKeys : { expression: "never", reference: "inline" };
            case "null": case "undefined":
                return { expression: "never", enumerated: true, reference: "narrow" };
            case "literal": case "enum": {
                const values = def.type === "literal" ? def.values : z.core.util.getEnumValues(def.entries);
                const keys = values.filter(isKeyLiteral);
                return {
                    expression: keys.map(v => JSON.stringify(v)).join(" | ") || "never",
                    enumerated: true, hasLiterals: keys.length > 0,
                    stringKeys: keys.some(k => typeof k === "string") ? "literal" : undefined,
                    numberKeys: keys.some(k => typeof k === "number") ? "literal" : undefined,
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
                // One index covers its literals in a union. In an intersection
                // every branch must admit the index for it to remain broad.
                const coverage = (kind: "stringKeys" | "numberKeys") => {
                    if (!union && parts.some(p => !p[kind])) return undefined;
                    const broad = (part: RecordKey) => part[kind] === "index";
                    if (union ? parts.some(broad) : parts.every(broad)) return "index";
                    if (parts.some(p => p[kind] === "literal")) return "literal";
                    // A numeric string pattern can still intersect a literal like "1".
                    return parts.some(p => p[kind] === "pattern") ? "pattern" : undefined;
                };
                const common: Omit<RecordKey, "expression"> = {
                    enumerated: union && parts.every(p => p.enumerated),
                    hasLiterals: parts.some(p => p.hasLiterals),
                    stringKeys: coverage("stringKeys"),
                    numberKeys: coverage("numberKeys"),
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
                return allKeys;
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

    function permitsMissingValue(def: z.core.$ZodRecordDef, optionalKeys: boolean): boolean {
        const missing = missingValue(def.valueType);
        if (missing !== "unknown" || !optionalKeys) return acceptsMissing(missing);
        let value = getTypeDef(def.valueType);
        // A default can be a factory. Preserve its optional input for open
        // records through compatible stages, without evaluating the default.
        while (!value.checks?.length) {
            if (value.type === "nullable" || value.type === "readonly") {
                value = getTypeDef(value.innerType);
            }
            else if (value.type === "pipe") {
                if (missingValue(value.in) === "defaulted") return true;
                const previous = getTypeDef(value.in);
                if (previous.type !== "pipe" || !isUnconstrainedPrimitive(value.out) ||
                    getTypeDef(previous.out).type !== getTypeDef(value.out).type) break;
                value = previous;
            }
            else break;
        }
        return false;
    }

    function appendRecordType(recordType: z.ZodType) {
        const def = recordType._zod.def as z.core.$ZodRecordDef;
        const { keyType, valueType } = def;
        const key = recordKey(keyType);
        const recordName = builtInType("Record");
        const emptyRecord = `${recordName}<string, never>`;
        // Record<never, V> would also allow objects with arbitrary properties.
        if (key.expression === "never") return append(emptyRecord);
        const optionalKeys = !key.enumerated || isPartialRecord(def);
        const optionalValues = key.hasLiterals && permitsMissingValue(def, optionalKeys);
        const optionalLiterals = optionalKeys && (key.stringKeys === "literal" || key.numberKeys === "literal");
        // An intersection can remove the number index but retain numeric strings.
        // Let TypeScript extract the surviving indexes from the final key type.
        const mixed = optionalLiterals && !optionalValues &&
            (key.stringKeys === "index" || key.numberKeys === "index" || key.mayBeEmpty);
        const partial = !mixed && (optionalValues || optionalLiterals);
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
            : mixed ? (mixedRecordAlias ??= availableAlias(`${entries[0][0]}MixedRecord`)) : recordName;
        append(record + "<");
        appendKey(key.expression);
        append(", ");
        appendType(valueType as z.ZodType);
        append(">");
        if (partial) append(">");
        if (key.mayBeEmpty) append(")");
    }

    function appendReadonlyType(readonlyType: z.ZodType) {
        append(builtInType("Readonly") + "<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType);
        append(">");
    }
}
