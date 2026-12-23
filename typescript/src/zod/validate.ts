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

function getTypeKind(type: z.ZodType): ZodTypeKind {
    return (type._zod.def as z.core.$ZodTypeDef).type;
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

const enum TypePrecedence {
    Union = 0,
    Intersection = 1,
    Object = 2
}

function getTypePrecedence(type: z.ZodType): TypePrecedence {
    switch (getTypeKind(type)) {
        case "enum":
        case "optional": // emitted as `T | undefined`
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
                return append(litValues.map(v => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? JSON.stringify(v) : "any").join(" | "));
            }
            case "enum":
                return append(Object.values((type._zod.def as z.core.$ZodEnumDef).entries).map(value => JSON.stringify(value)).join(" | "));
            case "optional":
                return appendUnionOrIntersectionTypes([(type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType, z.undefined()], TypePrecedence.Union);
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

    function appendRecordType(recordType: z.ZodType) {
        const record = recordType._zod.def as z.core.$ZodRecordDef;
        if (appendExclusiveStringRecord(record)) return;
        append("Record<");
        appendType(record.keyType as z.ZodType);
        append(", ");
        appendType(record.valueType as z.ZodType);
        append(">");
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
        append(`(${param} extends keyof globalThis.Object ? globalThis.Object[${param}] : never) }`);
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

    // Only infer overlap when every branch has a statically known set of string inputs.
    // Parsing candidate keys here could run user refinements or transforms.
    function appendExclusiveStringRecord(record: z.core.$ZodRecordDef): boolean {
        const key = record.keyType._zod.def as z.core.$ZodUnionDef;
        if (key.type !== "union" || key.inclusive !== false || key.checks?.length || record.mode === "loose") {
            return false;
        }
        let strings = 0;
        const counts = new Map<string, number>();
        for (const option of key.options) {
            const def = option._zod.def;
            if (def.checks?.length) return false;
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

        if (strings === 1) {
            // Each listed key also matches the unrestricted string branch.
            append("(globalThis.Record<string, ");
            appendType(record.valueType as z.ZodType);
            append(">");
            appendExcludedKeys([...counts.keys()]);
            append(")");
        }
        else if (strings > 1) {
            append("globalThis.Record<string, never>");
        }
        else {
            const unique = [...counts.keys()].filter(key => counts.get(key) === 1);
            // Zod checks every declared key in an exhaustive record, even if
            // absent. One overlapping key therefore makes the record impossible.
            if (record.keyType._zod.values && !("partial" in record && record.partial)) {
                if (unique.length === counts.size) return false;
                append("never");
            }
            else if (!unique.length) {
                append("globalThis.Record<string, never>");
            }
            else {
                // Within JSON, primitives and arrays can also have properties such
                // as length or toString. Neither is a record of named inputs.
                append("(object & { [globalThis.Symbol.iterator]?: never } & ");
                if (unique.some(name => name in Object.prototype)) {
                    appendOptionalMethodKeys(unique, record.valueType as z.ZodType);
                }
                else {
                    append(`globalThis.Partial<globalThis.Record<${unique.map(key => JSON.stringify(key)).join(" | ")}, `);
                    appendType(record.valueType as z.ZodType);
                    append(">>");
                }
                // Excess property checks alone don't cover assignments through variables.
                appendExcludedKeys([...counts.keys()].filter(name => counts.get(name) !== 1));
                append(")");
            }
        }
        return true;
    }

    function appendReadonlyType(readonlyType: z.ZodType) {
        append("Readonly<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType);
        append(">");
    }
}
