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

function isCoerced(type: z.ZodType): boolean {
    const def = getTypeDef(type);
    return "coerce" in def && !!def.coerce;
}

// The other branches of an intersection parse the same value. Each group supplies
// one of their results, and any schema in the group can be the one that does.
type Overlap = readonly (readonly z.core.$ZodType[])[];
type GetOverlap = (type: z.core.$ZodType) => Overlap;
type Count = <T>(entries: readonly T[]) => readonly T[];
type Part = readonly [type: z.core.$ZodType, overlap: Overlap, key?: string];

const unchanged = z.unknown();
const maxEntries = 10_000; // for one declaration, because the overlap of a shared type can differ on every path

// A check can assign a new value or change an object in place, so a type with checks isn't statically clear.
function findOverlap(type: z.core.$ZodType, getOverlap: GetOverlap, count: Count): Overlap {
    const def = getTypeDef(type);
    if (!def.checks?.length) {
        switch (def.type) {
            case "unknown": case "any": return [[unchanged]];
            case "optional": case "nullable": case "default": case "readonly": return getOverlap(def.innerType);
            case "intersection": return [...new Set([...count(getOverlap(def.left)), ...count(getOverlap(def.right))])];
            case "union": return [[...new Set(def.options.flatMap(option => getOverlap(option).flatMap(count)))]];
        }
    }
    return [[type]];
}

// Returns the keys of a record, where undefined stands for every key. Zod can leave a key to the other
// branch if a constrained key schema rejects it, so the keys of such a record aren't statically clear.
function getRecordKeys({ keyType }: z.core.$ZodRecordDef): (string | undefined)[] {
    const def = getTypeDef(keyType);
    if (def.checks?.length) return [];
    if (def.type === "literal") return def.values.map(String);
    if (def.type === "enum") return z.core.util.getEnumValues(def.entries).map(String);
    return isUnconstrainedPrimitive(keyType) && def.type === "string" ? [undefined] : [];
}

// Returns the schemas that can supply a property, or none if the property is dropped or isn't statically clear.
function getProperty(type: z.core.$ZodType, key: string | undefined, count: Count): z.core.$ZodType[] {
    const def = getTypeDef(type);
    if (type === unchanged) return [type];
    if (def.checks?.length) return [];
    if (def.type === "record") {
        return count(getRecordKeys(def)).some(known => known === undefined || known === key) ? [def.valueType] : [];
    }
    if (def.type !== "object") return [];
    if (key !== undefined && Object.prototype.propertyIsEnumerable.call(def.shape, key)) return [def.shape[key]];
    return def.catchall ? [def.catchall, ...(key === undefined ? Object.values(def.shape) : [])] : [];
}

function getPropertyOverlap(overlap: Overlap, keys: (string | undefined)[], getOverlap: GetOverlap, count: Count): Overlap {
    return overlap.map(group => {
        const properties = keys.flatMap(key => count(group).map(type => getProperty(type, key, count)));
        return properties.every(property => property.length) ? [...new Set(properties.flat().flatMap(property => getOverlap(property).flatMap(count)))] : [];
    }).filter(group => group.length);
}

// Returns the parts of a type that parse the same value or its properties, in the order in which they are emitted.
function getParts([type, overlap]: Part, getOverlap: GetOverlap, count: Count): Part[] {
    const def = getTypeDef(type);
    if (def.checks?.length) overlap = [];
    switch (def.type) {
        case "intersection":
            return [[def.left, [...overlap, ...getOverlap(def.right)]], [def.right, [...overlap, ...getOverlap(def.left)]]];
        case "object": return Object.entries(def.shape).map(([name, part]) => {
            // An optional property is emitted without its wrapper, so the checks of the wrapper count here.
            const isChecked = getTypeDef(part).type === "optional" && getTypeDef(part).checks?.length;
            return [part, isChecked ? [] : getPropertyOverlap(overlap, [name], getOverlap, count)];
        });
        case "record": return [[def.valueType, getPropertyOverlap(overlap, getRecordKeys(def), getOverlap, count)]];
        case "union": return def.options.map(option => [option, overlap]);
        case "optional": case "nullable": case "default": case "readonly": return [[def.innerType, overlap]];
    }
    return [];
}

// A custom check function, as in check() and superRefine(), can assign any value. A refinement has `fn` and only returns a result.
function hasCheckFunction(type: z.core.$ZodType): boolean {
    return !!getTypeDef(type).checks?.some(({ _zod: { def } }) => def.check === "custom" && !("fn" in def));
}

// Whether a schema can turn JSON input of another kind into a number or a date.
function mayCoerce(type: z.core.$ZodType, kind: "number" | "date"): boolean {
    const def = getTypeDef(type);
    switch (def.type) {
        case "number": case "date": return !!def.coerce && def.type === kind || hasCheckFunction(type);
        case "string": case "boolean": return hasCheckFunction(type);
        case "unknown": case "literal": case "enum": return !!def.checks?.length;
    }
    return true;
}

// Zod throws if one side of an intersection coerces an input and another side returns it as it is.
function isUnmergeable([type, overlap]: Part): boolean {
    const def = getTypeDef(type);
    return (def.type === "number" || def.type === "date") && !!def.coerce && !hasCheckFunction(type) &&
        overlap.some(group => !group.some(other => mayCoerce(other, def.type)));
}

function memoizeByType<T, K = z.core.$ZodType>(compute: (type: K) => T) {
    const cache = new Map<K, T>();
    return (type: K): T => {
        const cached = cache.get(type);
        if (cached !== undefined) return cached;
        const result = compute(type);
        cache.set(type, result);
        return result;
    };
}

// Tells whether a node reaches a match. Each node is read once, also when it is shared or part of a cycle.
function memoizeReach<T>(getNext: (node: T) => T[], isMatch: (node: T) => boolean) {
    const known = new Map<T, boolean>();
    return (root: T): boolean => {
        const users = new Map<T, T[]>([[root, []]]);
        for (const node of users.keys()) {
            for (const next of known.has(node) ? [] : getNext(node)) users.get(next)?.push(node) ?? users.set(next, [node]);
        }
        const reaching = new Set([...users.keys()].filter(node => known.get(node) ?? isMatch(node)));
        for (const node of reaching) users.get(node)!.forEach(user => reaching.add(user));
        for (const node of users.keys()) known.set(node, reaching.has(node));
        return reaching.has(root);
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
        case "number":
        case "date": // coerced inputs are emitted as unions
            return isCoerced(type) ? TypePrecedence.Union : TypePrecedence.Object;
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
    const narrowedTypes = new Map<string, { name: string, alias: string, type: z.ZodType, overlap: Overlap }>();
    const knownParts = new Map<string, Part>();
    let visited = 0; // entries that the analysis of the current declaration copied or read
    const count: Count = entries => (visited += entries.length) > maxEntries ? [] : entries;
    let getOverlap: GetOverlap;
    const reachesCoercion = memoizeReach<z.core.$ZodType>(type => getParts([type, []], () => [], keys => keys).map(([part]) => part), type => isCoerced(type as z.ZodType));
    // Without a coerced type there is nothing to narrow, so no overlap is computed.
    const getKnownParts = memoizeByType((part: Part): Part[] =>
        reachesCoercion(part[0]) && visited <= maxEntries ? count(getParts(part, getOverlap, count)).map(([child, childOverlap]) => getKnownPart(child, childOverlap)) : []);
    const isNarrowed = memoizeReach(getKnownParts, isUnmergeable);
    const ids = new Map<unknown, number>();
    let partOverlaps: Iterator<Overlap> = [].values(); // of the parts of the type that is being emitted, in order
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
            appendDeclaration(type);
        }
        else {
            append(`type ${name} = `);
            appendDeclaration(type);
            append(";");
        }
        appendNewLine();
    }
    // Emitting one form can add others.
    for (const { alias, type, overlap } of narrowedTypes.values()) {
        appendNewLine();
        append(`type ${alias} = `);
        appendDeclaration(type, overlap);
        append(";");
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

    // Past the limit, the declaration is emitted again and every type in it keeps all its inputs.
    function appendDeclaration(type: z.ZodType, overlap?: Overlap) {
        const start = result, aliases = narrowedTypes.size;
        knownParts.clear();
        visited = 0;
        getOverlap = memoizeByType(type => findOverlap(type, getOverlap, count));
        appendTypeDefinition(type, overlap);
        if (visited <= maxEntries) return;
        result = start;
        [...narrowedTypes.keys()].slice(aliases).forEach(key => narrowedTypes.delete(key));
        appendTypeDefinition(type);
    }

    function appendType(type: z.ZodType, minPrecedence = 0) {
        const overlap = partOverlaps.next().value ?? [];
        if (isUnmergeable([type, overlap])) return append(getTypeKind(type) === "date" ? builtInType("Date") : "number");
        const identity = getTypeIdentity(type);
        const name = namedTypes.get(identity);
        if (name) {
            append(getNarrowedName(name, type, overlap));
            return;
        }
        if (expandingTypes.has(identity)) {
            throw new Error("Recursive type reference detected in schema. Register the recursive type by name in the schema object to allow named type reference emission.");
        }
        expandingTypes.add(identity);
        const siblingOverlaps = partOverlaps;
        try {
            const parenthesize = getTypePrecedence(type) < minPrecedence;
            if (parenthesize) append("(");
            appendTypeDefinition(type, overlap);
            if (parenthesize) append(")");
        }
        finally {
            expandingTypes.delete(identity);
            partOverlaps = siblingOverlaps;
        }
    }

    function getId(value: unknown): number {
        if (!ids.has(value)) ids.set(value, ids.size);
        return ids.get(value)!;
    }

    // Returns one object for each type with its overlap, so that shared and recursive types are analyzed once.
    function getKnownPart(type: z.core.$ZodType, overlap: Overlap): Part {
        const groups = new Map(count(overlap).map(group => [count(group).map(getId).sort().join(), group]));
        const key = [getId(type), ...[...groups.keys()].sort()].join(";");
        if (!knownParts.has(key)) knownParts.set(key, [type, [...groups.values()], key]);
        return knownParts.get(key)!;
    }

    // Returns the same text for two overlaps that narrow the same parts of a type.
    function getForm(part: Part, forms = new Map<Part, string>()): string {
        if (!isNarrowed(part)) return "";
        if (!forms.has(part)) {
            forms.set(part, `recursive ${part[2]}`);
            forms.set(part, `${getId(count(getKnownParts(part)).map(child => getForm(child, forms)).join())}`);
        }
        return forms.get(part)!;
    }

    // A named type keeps its name. Where an overlap narrows it, each different form gets one declaration
    // of its own. The limit keeps the schema text small, because it becomes part of a prompt.
    function getNarrowedName(name: string, type: z.ZodType, overlap: Overlap): string {
        const form = overlap.length ? getForm(getKnownPart(type, overlap)) : "";
        if (!form || form === getForm(getKnownPart(type, []))) return name;
        const key = `${name} ${form}`;
        const known = narrowedTypes.get(key);
        if (known) return known.alias;
        if ([...narrowedTypes.values()].filter(other => other.name === name).length === 4) return name;
        const next = nextAlias;
        const alias = availableAlias(`${name}Parsed`);
        nextAlias = next;
        narrowedTypes.set(key, { name, alias, type, overlap });
        return alias;
    }

    function appendTypeDefinition(type: z.ZodType, overlap: Overlap = []) {
        const mayNarrow = visited <= maxEntries && (overlap.length || getTypeKind(type) === "intersection");
        const parts = mayNarrow ? getKnownParts(getKnownPart(type, overlap)) : [];
        partOverlaps = parts.map(([, partOverlap]) => partOverlap).values();
        switch (getTypeKind(type)) {
            case "string":
                return append("string");
            case "number":
            case "int":
                // Zod also coerces an empty string, booleans and null, but those are not meant as numbers.
                return append(isCoerced(type) ? "number | `${number}`" : "number");
            case "boolean":
                return append("boolean");
            case "date":
                // JSON has no Date, so a coerced date is date text or a timestamp.
                return append(isCoerced(type) ? "string | number" : builtInType("Date"));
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

    function appendReadonlyType(readonlyType: z.ZodType) {
        append(builtInType("Readonly") + "<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType);
        append(">");
    }
}
