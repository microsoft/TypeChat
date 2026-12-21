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

function getTypeIdentity(type: z.ZodType): object {
    switch (getTypeKind(type)) {
        case "object":
            return (type._zod.def as z.core.$ZodObjectDef).shape;
        case "enum":
            return (type._zod.def as z.core.$ZodEnumDef).entries;
        case "union":
            return (type._zod.def as z.core.$ZodUnionDef).options;
    }
    return type;
}

function isKeyLiteral(value: z.core.util.Literal): value is string | number {
    return typeof value === "string" || typeof value === "number";
}

// Keep literals distinct from broad key types so intersections can rule out
// disjoint inputs. null marks a non-key member that needs to be filtered out.
const stringKeys = Symbol("string keys");
const numberKeys = Symbol("number keys");
const coercedKeys = Symbol("string keys accepted through coercion");
type KeyInput = string | number | typeof stringKeys | typeof numberKeys | typeof coercedKeys | null;
type KeyInputs = ReadonlySet<KeyInput>;

function includesKey(inputs: KeyInputs, key: KeyInput): boolean {
    return inputs.has(key) || (typeof key === "string" && inputs.has(stringKeys)) ||
        (typeof key === "number" && inputs.has(numberKeys));
}

function collectKeyInputs(type: z.core.$ZodType, inputsOf: (type: z.core.$ZodType) => KeyInputs): KeyInputs {
    const def = getTypeDef(type);
    switch (def.type) {
        case "string":
            return new Set([stringKeys]);
        case "number":
            return new Set([numberKeys]);
        case "enum":
            return new Set(z.core.util.getEnumValues(def.entries));
        case "boolean":
        case "bigint":
        case "date":
            return def.coerce ? new Set([stringKeys, coercedKeys]) : new Set([null]);
        case "null":
        case "undefined":
        case "never":
        case "void":
            return new Set([null]);
        case "nullable":
        case "optional":
            return new Set([...inputsOf(def.innerType), null]);
        case "literal":
            return new Set(def.values.map(v => isKeyLiteral(v) ? v : null));
        case "union":
            return new Set(def.options.flatMap(option => [...inputsOf(option)]));
        case "intersection": {
            const left = inputsOf(def.left);
            const right = inputsOf(def.right);
            return new Set([...left, ...right].filter(key => includesKey(left, key) && includesKey(right, key)));
        }
        case "pipe":
            return inputsOf(def.in);
        case "readonly":
        case "default":
            return inputsOf(def.innerType);
    }
    return new Set([stringKeys, numberKeys, null]);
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
    }
    return TypePrecedence.Object;
}

function isValidPropertyName(name: string): boolean {
    return /^[a-zA-Z_$][0-9a-zA-Z_$]*$/.test(name);
}

/**
 * Returns the TypeScript source code corresponding to a Zod schema. The schema is supplied as an object where each
 * property provides a name for an associated Zod type. The return value is a string containing the TypeScript source
 * code corresponding to the schema. Each property of the schema object is emitted as a named `interface` or `type`
 * declaration for the associated type and is referenced by that name in the emitted type declarations. Other types
 * referenced in the schema are emitted in their structural form.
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
    const recordKeyInputs = new Map<z.core.$ZodType, KeyInputs>();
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
            let inlineComment: string | undefined;
            if (getTypeKind(type) === "optional") {
                const wrapperDescription = type.description;
                if (wrapperDescription) {
                    for (const line of wrapperDescription.split("\n")) {
                        append(`// ${line}`);
                        appendNewLine();
                    }
                }
                append(propertyName);
                append("?");
                type = (type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType;
            } else {
                inlineComment = type.description;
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

    function getKeyInputs(type: z.core.$ZodType): KeyInputs {
        let inputs = recordKeyInputs.get(type);
        if (!inputs) {
            inputs = collectKeyInputs(type, getKeyInputs);
            recordKeyInputs.set(type, inputs);
        }
        return inputs;
    }

    function getRecordKeyKind(type: z.core.$ZodType): "key" | "empty" | "mixed" | "coerced" {
        const inputs = getKeyInputs(type);
        if (!inputs.size || (inputs.size === 1 && inputs.has(null))) return "empty";
        if (inputs.has(coercedKeys)) return "coerced";
        return inputs.has(null) ? "mixed" : "key";
    }

    function appendRecordKey(type: z.ZodType, kind = getRecordKeyKind(type)): void {
        if (kind === "key") return appendType(type);
        if (kind === "coerced") return append("string");
        if (!namedTypes.has(getTypeIdentity(type))) {
            const def = getTypeDef(type);
            switch (def.type) {
                case "pipe":
                    return appendRecordKey(def.in as z.ZodType);
                case "optional":
                case "nullable":
                case "readonly":
                case "default":
                    return appendRecordKey(def.innerType as z.ZodType);
                case "literal":
                    return append(def.values.filter(isKeyLiteral).map(v => JSON.stringify(v)).join(" | "));
                case "union": {
                    let first = true;
                    for (const option of def.options) {
                        const optionKind = getRecordKeyKind(option);
                        if (optionKind === "empty") continue;
                        if (!first) append(" | ");
                        appendRecordKey(option as z.ZodType, optionKind);
                        first = false;
                    }
                    return;
                }
            }
        }
        // Narrow the whole key expression. A schema declaration can shadow PropertyKey.
        appendType(type, TypePrecedence.Intersection);
        append(" & (string | number | symbol)");
    }

    function appendRecordType(recordType: z.ZodType) {
        const def = recordType._zod.def as z.core.$ZodRecordDef;
        const { keyType, valueType } = def;
        const kind = getRecordKeyKind(keyType);
        // Record<never, V> would also allow objects with arbitrary properties.
        if (kind === "empty") return append("Record<string, never>");
        const inputs = getKeyInputs(keyType);
        const hasLiteralKeys = [...inputs].some(key =>
            (typeof key === "string" && !inputs.has(stringKeys)) || (typeof key === "number" && !inputs.has(numberKeys)));
        // Earlier Zod 4 versions clear the key's values for partialRecord instead of setting def.partial.
        const partial = hasLiteralKeys && (("partial" in def && def.partial === true) ||
            !keyType._zod.values || valueType._zod.optin !== undefined);
        if (partial) append("globalThis.Partial<");
        append("Record<");
        appendRecordKey(keyType as z.ZodType, kind);
        append(", ");
        appendType(valueType as z.ZodType);
        append(">");
        if (partial) append(">");
    }

    function appendReadonlyType(readonlyType: z.ZodType) {
        append("Readonly<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType);
        append(">");
    }
}
