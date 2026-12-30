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

// Inspect the input side only. Calling isOptional() can run default factories and transforms.
// The marker alone does not prove omission succeeds: a later pipe stage or a
// nonoptional wrapper can still reject the undefined an optional stage forwards.
// appendObjectType therefore also runs the absent-property analysis in
// omissionResult below. That analysis is separate from missingValue, whose
// explicit-undefined semantics enumerated record values rely on: an absent
// property, an absence forwarded through a pipe stage, and an explicit
// undefined are three different inputs (exactOptional accepts the first two
// and rejects the third; a default inside nonoptional supplies a value for
// the last two but cannot rescue a directly absent property).
function findOptionalInput(type: z.ZodType): z.ZodType | undefined {
    const def = getTypeDef(type);
    switch (def.type) {
        case "optional":
        case "default":
            return type;
        case "readonly":
        case "nullable":
        case "nonoptional":
            return findOptionalInput(def.innerType as z.ZodType);
        case "pipe":
            return findOptionalInput(def.in as z.ZodType);
    }
}

// A description can sit on any wrapper along the input path (for example
// z.string().optional().describe("SKU").pipe(z.string())). Look it up
// independently of whether the property ends up optional, so making a
// property required never drops its comment.
function findDescription(type: z.ZodType): string | undefined {
    if (type.description) return type.description;
    const def = getTypeDef(type);
    switch (def.type) {
        case "optional":
        case "nullable":
        case "readonly":
        case "nonoptional":
        case "default":
        case "prefault":
        case "catch":
            return findDescription(def.innerType as z.ZodType);
        case "pipe":
            return findDescription(def.in as z.ZodType);
        default:
            return undefined;
    }
}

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
    // The bare name is the first choice, so the first retry is RecordInputKey2
    // for a base of RecordInputKey. Only collisions advance this per-render counter.
    let nextAlias = 2;
    const recordKey = memoizeByType(projectRecordKey);
    const missingValue = memoizeByType((type): MissingValue => {
        const result = recordValueOnMissingInput(type);
        // A refinement can invalidate a match, but cannot rescue a rejected input.
        return acceptsMissing(result) && getTypeDef(type).checks?.length ? "unknown" : result;
    });

    // Absent-property analysis for object fields. The input distinguishes a
    // directly absent property ("absent"), an absence forwarded through a
    // pipe stage ("forwarded"), and an explicit undefined ("undefined").
    // The result separates whether the input is accepted from what value, if
    // any, is known to reach the next stage: a refinement can invalidate
    // acceptance but cannot replace the value, so an unknown acceptance with
    // a known forwarded absence still proves a downstream rejection. No
    // default factory, transform, or refinement callback is ever invoked.
    type OmissionInput = "absent" | "forwarded" | "undefined";
    interface OmissionResult {
        accept: "yes" | "unknown" | "no";
        value: "absent" | "undefined" | "defaulted" | "handled" | "unknown";
    }
    function omissionResult(type: z.core.$ZodType, input: OmissionInput): OmissionResult {
        const result = omissionResultInner(type, input);
        // A refinement can invalidate a match, but cannot replace the value.
        return result.accept === "yes" && getTypeDef(type).checks?.length
            ? { accept: "unknown", value: result.value }
            : result;
    }
    function omissionResultInner(type: z.core.$ZodType, input: OmissionInput): OmissionResult {
        const def = getTypeDef(type);
        switch (def.type) {
            case "optional": {
                if (type._zod.traits.has("$ZodExactOptional")) {
                    // Absence (direct or forwarded) is accepted; an explicit
                    // undefined is not.
                    return input === "undefined" ? { accept: "no", value: "unknown" } : { accept: "yes", value: "absent" };
                }
                const inner = omissionResult(def.innerType, input);
                if (inner.accept === "yes" && (inner.value === "defaulted" || inner.value === "handled")) {
                    // Whether an optional wrapper preserves a value supplied
                    // by an inner pipe is version-dependent (Zod 4.4.3 drops
                    // a default-then-transform value that 4.6.7 forwards), so
                    // only the acceptance is known, not the value.
                    return getTypeDef(def.innerType).type === "pipe"
                        ? { accept: "yes", value: "unknown" }
                        : inner;
                }
                // The optional wrapper itself accepts absence and undefined.
                return { accept: "yes", value: input === "undefined" ? "undefined" : "absent" };
            }
            case "default":
                return { accept: "yes", value: "defaulted" };
            case "prefault":
                return isUnconstrainedPrimitive(def.innerType)
                    ? { accept: "yes", value: "defaulted" }
                    : { accept: "unknown", value: "unknown" };
            case "nonoptional": {
                // A directly absent property is rejected before the inner
                // schema can supply a value. A forwarded absence or explicit
                // undefined reaches the inner schema, so a default inside
                // can still supply one.
                if (input === "absent") return { accept: "no", value: "unknown" };
                const inner = omissionResult(def.innerType, input);
                return inner.accept !== "no" && (inner.value === "absent" || inner.value === "undefined")
                    ? { accept: "no", value: "unknown" }
                    : inner;
            }
            case "nullable":
            case "readonly":
                return omissionResult(def.innerType, input);
            case "pipe": {
                const stage = omissionResult(def.in, input);
                if (stage.accept === "no") return stage;
                if (stage.value === "absent" || stage.value === "undefined") {
                    const next = omissionResult(def.out, stage.value === "absent" ? "forwarded" : "undefined");
                    // A proven downstream rejection stands even when an
                    // upstream refinement leaves acceptance unknown, because
                    // the refinement cannot replace the forwarded value.
                    if (next.accept === "no") return next;
                    return stage.accept === "unknown" || next.accept === "unknown"
                        ? { accept: "unknown", value: next.value }
                        : next;
                }
                // A supplied value reaches the next stage. Reuse the
                // explicit-undefined analysis for whether it is accepted
                // there; a handled (transformed) value is not a proven
                // rejection, while an unknown value cannot justify omission
                // when a later stage is known to need one.
                if (stage.accept === "yes" && (stage.value === "defaulted" || stage.value === "handled") && getTypeDef(def.out).type === "transform") {
                    return { accept: "yes", value: "handled" };
                }
                const combined = missingValue(type);
                if (combined === "rejected") return { accept: "no", value: "unknown" };
                if (combined === "unknown") {
                    return stage.value === "handled"
                        ? { accept: "yes", value: "handled" }
                        : { accept: "unknown", value: "unknown" };
                }
                return { accept: "yes", value: combined };
            }
            case "union": {
                const results = def.options.map(option => omissionResult(option, input));
                const accepted = results.filter(result => result.accept === "yes");
                if (accepted.length && def.inclusive === false && (accepted.length > 1 || results.some(result => result.accept === "unknown"))) {
                    return { accept: "unknown", value: "unknown" };
                }
                if (accepted.length) {
                    return accepted.every(result => result.value === accepted[0].value)
                        ? accepted[0]
                        : { accept: "yes", value: "handled" };
                }
                return results.some(result => result.accept === "unknown")
                    ? { accept: "unknown", value: "unknown" }
                    : { accept: "no", value: "unknown" };
            }
            case "intersection": {
                const left = omissionResult(def.left, input);
                const right = omissionResult(def.right, input);
                if (left.accept === "no" || right.accept === "no") return { accept: "no", value: "unknown" };
                if (left.accept === "unknown" || right.accept === "unknown") return { accept: "unknown", value: "unknown" };
                return left.value === right.value ? left : { accept: "yes", value: "handled" };
            }
            default: {
                const missing = missingValue(type);
                return missing === "rejected"
                    ? { accept: "no", value: "unknown" }
                    : missing === "unknown"
                        ? { accept: "unknown", value: "unknown" }
                        : { accept: "yes", value: missing };
            }
        }
    }
    for (const [name, type] of entries) {
        if (result) {
            appendNewLine();
        }
        const description = type.description;
        if (description) {
            for (const comment of description.split("\n")) {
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
                return append("Date");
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
                return append(Object.values((type._zod.def as z.core.$ZodEnumDef).entries).map(value => JSON.stringify(value)).join(" | "));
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
            const optionalMarker = findOptionalInput(type);
            // Omission is allowed unless it is proven rejected, or acceptance
            // is unknown because the value a later stage needs is unknown
            // (the version-dependent default-then-transform case).
            const omission = optionalMarker ? omissionResult(type, "absent") : undefined;
            const optionalInput = optionalMarker && omission!.accept !== "no" &&
                !(omission!.accept === "unknown" && omission!.value === "unknown") ? optionalMarker : undefined;
            let inlineComment: string | undefined;
            if (optionalInput) {
                const wrapperDescription = findDescription(type);
                if (wrapperDescription) {
                    for (const line of wrapperDescription.split("\n")) {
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
                inlineComment = findDescription(type);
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
            case "catch": case "transform": return "handled";
            case "custom": case "lazy": return "unknown";
            case "string": case "boolean":
                // Coercion produces "undefined" or false, but a subsequent check can reject it.
                if (!def.coerce) return "rejected";
                return isUnconstrainedPrimitive(type) ? "handled" : "unknown";
            case "nullable": case "readonly": return missingValue(def.innerType);
            case "nonoptional":
                // Omission reaches nonoptional as undefined before the inner
                // schema (even a default) can supply a value.
                return "rejected";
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

    function addKeyAlias(base: string, expression: KeyExpression): string {
        let alias = base;
        // Generated aliases and user-supplied type names share a namespace.
        while (Object.prototype.hasOwnProperty.call(schema, alias) || keyAliases.has(alias)) {
            alias = `${base}${nextAlias++}`;
        }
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
        append("Record<");
        appendKey(key.expression);
        append(", ");
        appendType(valueType as z.ZodType);
        append(">");
        if (partial) append(">");
        if (key.mayBeEmpty) append(")");
    }

    function appendReadonlyType(readonlyType: z.ZodType) {
        append("Readonly<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType);
        append(">");
    }
}
