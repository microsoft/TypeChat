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
            return getUnionIdentity(def);
    }
    return type;
}

type UnionDef = z.core.$ZodUnionDef | z.core.$ZodDiscriminatedUnionDef;

const discriminatedUnionIdentities = new WeakMap<UnionDef["options"], Map<string, object>>();

// Clones of a union share its options, but so can a regular union and discriminated unions. Those accept different
// inputs, so the discriminator and the fallback are part of the identity.
function getUnionIdentity(def: UnionDef): object {
    if (!("discriminator" in def)) return def.options;
    let identities = discriminatedUnionIdentities.get(def.options);
    if (!identities) discriminatedUnionIdentities.set(def.options, identities = new Map());
    const key = JSON.stringify([def.discriminator, !!def.unionFallback]);
    let identity = identities.get(key);
    if (!identity) identities.set(key, identity = {});
    return identity;
}

// What the enclosing discriminated unions need from a tag so that Zod selects this branch. The branch accepts the
// intersection of this and its own type for the tag, whether it is emitted inline or by name.
interface TagRule {
    // Any value of `type` when absent, or any value but `undefined` when both are absent.
    values?: readonly z.core.util.Primitive[] | undefined;
    type?: string;
    optional: boolean;
}
type TagRules = ReadonlyMap<string, TagRule>;
const noTagRules: TagRules = new Map();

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
    const cache = new WeakMap<z.core.$ZodType, T>();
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

// Zod accepts a missing value for exactOptional, but not the value `undefined`.
function isExactOptional(type: z.core.$ZodType): boolean {
    return type._zod.traits.has("$ZodExactOptional");
}

const enum TypePrecedence {
    Union = 0,
    Intersection = 1,
    Object = 2
}

function getTypePrecedence(type: z.ZodType, addsUndefined: (type: z.core.$ZodType) => boolean): TypePrecedence {
    switch (getTypeKind(type)) {
        case "enum":
        case "nullable": // emitted as `T | null`
        case "union": // covers both z.union() and z.discriminatedUnion() — Zod v4 merged discriminated unions into the regular union type kind ("ZodDiscriminatedUnion" in v3)
            return TypePrecedence.Union;
        case "optional": // emitted as `T | undefined`, or as `T` for most exactOptional schemas
            return addsUndefined(type) ? TypePrecedence.Union : getTypePrecedence((type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType, addsUndefined);
        case "literal": // a multi-value literal is emitted as a union of its values
            return (type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values.length > 1 ? TypePrecedence.Union : TypePrecedence.Object;
        case "intersection":
            return TypePrecedence.Intersection;
        case "literal": {
            const values = (type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values;
            return values.length > 1 ? TypePrecedence.Union : TypePrecedence.Object;
        }
        case "pipe":
            return getTypePrecedence((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType, addsUndefined);
        case "default":
        case "prefault":
            return getTypePrecedence((type._zod.def as z.core.$ZodDefaultDef | z.core.$ZodPrefaultDef).innerType as z.ZodType, addsUndefined);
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

function getPropertyName(name: string): string {
    return isValidPropertyName(name) ? name : JSON.stringify(name);
}

function getLiteralText(values: Iterable<z.core.util.Primitive>): string {
    return Array.from(values, v => v === undefined ? "undefined" : typeof v === "bigint" ? `${v}n` : JSON.stringify(v)).join(" | ");
}

function getTagText(values: readonly z.core.util.Primitive[]): string {
    return getLiteralText(values) || "never";
}

function getTagProperty(tag: string, { values, type = "{} | null", optional }: TagRule): string {
    return `${getPropertyName(tag)}${optional ? "?" : ""}: ${values ? getTagText(values) : type};`;
}

// Inspect the input side only. Calling isOptional() can run default factories and transforms.
function getOptionalInput(type: z.ZodType): z.ZodType | undefined {
    switch (getTypeKind(type)) {
        case "optional":
        case "default":
        case "prefault":
            return type;
        case "nullable":
        case "readonly":
            return getOptionalInput((type._zod.def as z.core.$ZodNullableDef | z.core.$ZodReadonlyDef).innerType as z.ZodType);
        case "pipe":
            return getOptionalInput((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType);
    }
}

// A tag can have the name of an inherited property, like "constructor".
function getOwn<T>(properties: Readonly<Record<string, T>> | undefined, name: string): T | undefined {
    return properties && Object.prototype.hasOwnProperty.call(properties, name) ? properties[name] : undefined;
}

// Reading the tag values of a lazy schema would run its factory. Unions can share options, so visit each schema once.
const hasLazyBranch = memoizeByType((type): boolean => {
    const def = getTypeDef(type);
    switch (def.type) {
        case "lazy":
            return true;
        case "readonly":
            return hasLazyBranch(def.innerType);
        case "pipe":
            return hasLazyBranch(def.in);
        case "union":
            return def.options.some(hasLazyBranch);
    }
    return false;
});

// Zod reports no values for a tag that is not declared, or that is a type like z.string().
function getTagValues(type: z.core.$ZodType, tag: string): ReadonlySet<z.core.util.Primitive> | undefined {
    return hasLazyBranch(type) ? undefined : getOwn(type._zod.propValues, tag);
}

// Zod looks up the tag of a discriminated union in a table, where a missing tag is `undefined`. Which wrappers claim
// that entry differs between Zod versions, so read the values Zod reports. Unless exactly one branch claims it, a
// missing tag selects nothing. A lazy branch might claim it, so it counts as a claim too. With `unionFallback`, Zod
// tries the branches in turn when the tag selects none, so any other value can be valid. A missing tag that selects a
// branch never reaches the others, so those require it. The same is true for a value that selects a branch, but
// TypeScript has no type for "any string except these".
function getOwnTagRule(def: UnionDef): (option: z.core.$ZodType) => TagRule | undefined {
    if (!("discriminator" in def)) return () => undefined;
    const claims = def.options.filter(option => hasLazyBranch(option) || getTagValues(option, def.discriminator)?.has(undefined));
    const selected = claims.length === 1 ? claims[0] : undefined;
    if (def.unionFallback) return option => selected && option !== selected && !hasLazyBranch(selected) ? { optional: false } : undefined;
    return option => {
        const optional = option === selected;
        if (hasLazyBranch(option)) return optional ? undefined : { optional };
        return { values: Array.from(getTagValues(option, def.discriminator) ?? []).filter(value => value !== undefined), optional };
    };
}

function addTagRule(tagRules: TagRules, tag: string, rule: TagRule | undefined): TagRules {
    if (!rule) return tagRules;
    const outer = tagRules.get(tag);
    return new Map(tagRules).set(tag, { values: rule.values ?? outer?.values, optional: rule.optional && outer?.optional !== false });
}

// Whether the input type of a schema has room for a tag value. Like the emitted types, this leaves checks to Zod, and a
// schema with an unknown input, like a lazy one, counts as accepting the value. No user code runs. With `anyOfType`, the
// value stands for its whole type, and a symbol for all but strings, numbers, booleans, bigints, null and undefined.
function mayAcceptValue(type: z.core.$ZodType, value: z.core.util.Primitive, anyOfType = false, results = new Map<z.core.$ZodType, boolean>()): boolean {
    // Unions can share options and a schema can contain itself, so check each schema once.
    const accepts = (inner: z.core.$ZodType): boolean => {
        if (!results.has(inner)) {
            results.set(inner, false);
            results.set(inner, mayAcceptValue(inner, value, anyOfType, results));
        }
        return !!results.get(inner);
    };
    const matches = (other: unknown) => other === value || (anyOfType && typeof other === typeof value);
    const def = getTypeDef(type);
    switch (def.type) {
        case "string": case "number": case "boolean": case "bigint":
            return !!def.coerce || typeof value === def.type;
        case "date":
            return !!def.coerce || typeof value === "symbol";
        case "template_literal":
            return typeof value === "string";
        case "null":
            return value === null;
        case "literal":
            return def.values.some(matches);
        case "enum":
            return z.core.util.getEnumValues(def.entries).some(matches);
        case "nullable":
            return value === null || accepts(def.innerType);
        case "optional":
            return value === undefined || accepts(def.innerType);
        case "default": case "prefault": case "readonly":
            return accepts(def.innerType);
        case "pipe":
            return accepts(def.in);
        case "union":
            return def.options.some(accepts);
        case "intersection":
            return accepts(def.left) && accepts(def.right);
        case "undefined": case "void":
            return value === undefined;
        case "never":
            return false;
        case "nan": case "symbol":
        case "object": case "array": case "tuple": case "record": case "map": case "set": case "file": case "function":
            return typeof value === (anyOfType && def.type === "nan" ? "number" : "symbol");
    }
    return true;
}

// Limits the rule for an object that does not declare the tag. z.object() drops an unknown key, but z.strictObject()
// rejects it and a catchall limits its type.
function limitTagRule(type: z.core.$ZodType, tag: string, rule: TagRule): TagRule {
    const def = getTypeDef(type);
    switch (def.type) {
        case "readonly":
            return limitTagRule(def.innerType, tag, rule);
        case "pipe":
            return limitTagRule(def.in, tag, rule);
        case "object": {
            const { catchall } = def;
            if (!catchall || getOwn(def.shape, tag)) return rule;
            if (!rule.values) {
                if (mayAcceptValue(catchall, Symbol(), true)) return rule;
                const samples = ["", 0, false, BigInt(0), null].filter(sample => mayAcceptValue(catchall, sample, true));
                return { ...rule, type: samples.map(sample => sample === null ? "null" : typeof sample).join(" | ") || "never" };
            }
            return { ...rule, values: rule.values.filter(value => mayAcceptValue(catchall, value)) };
        }
    }
    return rule;
}

// Whether a schema is `z.any()`, also behind a wrapper, on the input side of a pipe or in a union.
function isAnyInput(type: z.core.$ZodType, visited = new Set<z.core.$ZodType>()): boolean {
    if (visited.has(type)) return false;
    visited.add(type);
    const def = getTypeDef(type);
    if (def.type === "union") return def.options.some(option => isAnyInput(option, visited));
    return def.type === "any" || ("innerType" in def ? isAnyInput(def.innerType, visited) : def.type === "pipe" && isAnyInput(def.in, visited));
}

// Whether a branch rejects a tag that the rule leaves in. One rule next to the name of a union cannot express that,
// and TypeScript can ignore a rule next to a tag of type `any`.
function rejectsTag(type: z.core.$ZodType, tag: string, rule: TagRule, visited = new Set<z.core.$ZodType>()): boolean {
    if (visited.has(type)) return false;
    visited.add(type);
    const def = getTypeDef(type);
    switch (def.type) {
        case "object": {
            const field = getOwn(def.shape, tag);
            if (field) return isAnyInput(field);
            const limited = limitTagRule(type, tag, rule);
            return limited.values?.length !== rule.values?.length || limited.type !== rule.type;
        }
        case "readonly":
            return rejectsTag(def.innerType, tag, rule, visited);
        case "pipe":
            return rejectsTag(def.in, tag, rule, visited);
        case "union":
            return def.options.some(option => rejectsTag(option, tag, rule, visited));
    }
    return false;
}

// Whether the text emitted for a branch of a discriminated union accepts a tag that the rule does not.
function needsTagRule(type: z.core.$ZodType, tag: string, rule: TagRule, visited = new Map<z.core.$ZodType, Set<string>>()): boolean {
    // Unions can share options, so check each schema once for each kind of rule.
    const kind = `${!!rule.values} ${rule.optional}`;
    const kinds = visited.get(type) ?? new Set();
    if (kinds.has(kind)) return false;
    visited.set(type, kinds.add(kind));
    const def = getTypeDef(type);
    switch (def.type) {
        case "object": {
            const field = getOwn(def.shape, tag);
            const values = getTagValues(type, tag);
            const omittable = !field || !!getOptionalInput(field as z.ZodType) || (values ? values.has(undefined) : mayAcceptValue(field, undefined));
            return (omittable && !rule.optional) || (!!rule.values && !values);
        }
        case "readonly":
            return needsTagRule(def.innerType, tag, rule, visited);
        case "pipe":
            return needsTagRule(def.in, tag, rule, visited);
        case "union": {
            const getOwnRule = getOwnTagRule(def);
            return def.options.some(option => {
                const own = "discriminator" in def && def.discriminator === tag ? getOwnRule(option) : undefined;
                return needsTagRule(option, tag, {
                    values: own?.values ? undefined : rule.values,
                    optional: rule.optional || own?.optional === false
                }, visited);
            });
        }
    }
    return false;
}

// Whether the schema accepts every value of its input type, such as the value of a prefault.
function acceptsEveryInput(type: z.core.$ZodType): boolean {
    const def = getTypeDef(type);
    switch (def.type) {
        case "literal": case "enum":
            return !def.checks?.length;
        case "nullable": case "readonly":
            return !def.checks?.length && acceptsEveryInput(def.innerType);
    }
    return isUnconstrainedPrimitive(type);
}

// Whether Zod can leave the value out of its output. This is unknown for a lazy schema, because Zod's own `optout`
// runs its factory, so do not count on it.
const mayOmitOutput = memoizeByType((type): boolean => {
    const def = getTypeDef(type);
    switch (def.type) {
        case "optional":
            return true;
        case "nullable": case "readonly": case "catch":
            return mayOmitOutput(def.innerType);
        case "pipe":
            return mayOmitOutput(def.out);
        case "union":
            return def.options.some(mayOmitOutput);
    }
    return false;
});

function getRequiredInput(type: z.ZodType): z.ZodType {
    if (!getOptionalInput(type)) return type;
    const def = getTypeDef(type);
    switch (def.type) {
        case "nullable":
            return z.nullable(getRequiredInput(def.innerType as z.ZodType));
        case "optional": case "default": case "prefault": case "readonly":
            return getRequiredInput(def.innerType as z.ZodType);
        case "pipe":
            return getRequiredInput(def.in as z.ZodType);
    }
    return type;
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
    const taggedTypes = new Map<string, { alias: string, type: z.ZodType, tagRules: TagRules }>();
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
    // Emitting one form can add others.
    for (const { alias, type, tagRules } of taggedTypes.values()) {
        appendNewLine();
        append(`type ${alias} = `);
        appendTypeDefinition(type, tagRules);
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

    function appendType(type: z.ZodType, minPrecedence = 0, tagRules = noTagRules) {
        const identity = getTypeIdentity(type);
        const name = namedTypes.get(identity);
        if (name) {
            // The declaration can also be used outside the union, so limit the tag only here.
            const rules = Array.from(tagRules, ([tag, rule]): [string, TagRule] => [tag, limitTagRule(type, tag, rule)]);
            if (rules.some(([tag, rule]) => rejectsTag(type, tag, rule))) return append(getTaggedName(name, type, tagRules));
            append(name);
            return appendTagRules(rules.filter(([tag, rule]) => needsTagRule(type, tag, rule)));
        }
        if (expandingTypes.has(identity)) {
            throw new Error("Recursive type reference detected in schema. Register the recursive type by name in the schema object to allow named type reference emission.");
        }
        expandingTypes.add(identity);
        try {
            const parenthesize = getTypePrecedence(type, addsUndefined) < minPrecedence;
            if (parenthesize) append("(");
            appendTypeDefinition(type, tagRules);
            if (parenthesize) append(")");
        }
        finally {
            expandingTypes.delete(identity);
        }
    }

    // The branches of a named union can need different limits for a tag. That form gets one declaration of its own.
    function getTaggedName(name: string, type: z.ZodType, tagRules: TagRules): string {
        const key = [name, ...Array.from(tagRules, ([tag, rule]) => getTagProperty(tag, rule))].join(" ");
        let tagged = taggedTypes.get(key);
        if (!tagged) taggedTypes.set(key, tagged = { alias: availableAlias(`${name}Tagged`), type, tagRules });
        return tagged.alias;
    }

    function appendTypeDefinition(type: z.ZodType, tagRules = noTagRules) {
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
                return appendObjectType(type, tagRules);
            case "union": { // covers both z.union() and z.discriminatedUnion() — Zod v4 merged discriminated unions into the regular union type kind ("ZodDiscriminatedUnion" in v3); both have an `options` array
                const unionDef = type._zod.def as UnionDef;
                const getOwnRule = getOwnTagRule(unionDef);
                return appendUnionOrIntersectionTypes(unionDef.options as readonly z.ZodType[], TypePrecedence.Union,
                    option => "discriminator" in unionDef ? addTagRule(tagRules, unionDef.discriminator, getOwnRule(option)) : tagRules);
            }
            case "intersection": {
                const intersectionDef = type._zod.def as z.core.$ZodIntersectionDef;
                return appendUnionOrIntersectionTypes([intersectionDef.left as z.ZodType, intersectionDef.right as z.ZodType], TypePrecedence.Intersection);
            }
            case "tuple":
                return appendTupleType(type);
            case "record":
                return appendRecordType(type);
            case "literal":
                return append(getLiteralText((type._zod.def as z.core.$ZodLiteralDef<z.core.util.Literal>).values));
            case "enum":
                // A numeric TypeScript enum's entries also hold reverse mappings, and `options` still includes them before
                // Zod 4.6. `_zod.values` leaves them out, but Zod 4.4 clears it on the key schema of a partial record.
                return append(z.core.util.getEnumValues((type._zod.def as z.core.$ZodEnumDef).entries).map(value => JSON.stringify(value)).join(" | ") || "never");
            case "optional":
                if (!addsUndefined(type)) return appendType((type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType);
                return appendUnionOrIntersectionTypes([(type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType, z.undefined()], TypePrecedence.Union);
            case "nullable":
                return appendUnionOrIntersectionTypes([(type._zod.def as z.core.$ZodNullableDef).innerType as z.ZodType, z.null()], TypePrecedence.Union);
            case "readonly":
                return appendReadonlyType(type, tagRules);
            case "pipe":
                return appendType((type._zod.def as z.core.$ZodPipeDef).in as z.ZodType, 0, tagRules);
            case "default":
            case "prefault":
                return appendType((type._zod.def as z.core.$ZodDefaultDef | z.core.$ZodPrefaultDef).innerType as z.ZodType);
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

    function appendObjectType(objectType: z.ZodType, tagRules = noTagRules) {
        append("{");
        appendNewLine();
        indent++;
        const shape = (objectType._zod.def as z.core.$ZodObjectDef).shape;
        for (const [tag, rule] of tagRules) {
            if (getOwn(shape, tag)) continue;
            append(getTagProperty(tag, limitTagRule(objectType, tag, rule)));
            appendNewLine();
        }
        for (let [name, type] of Object.entries(shape) as [string, z.ZodType][]) {
            const propertyName = getPropertyName(name);
            const optionalInput = getOptionalInput(type);
            const tagRequired = tagRules.get(name)?.optional === false;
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
                if (tagRequired) {
                    type = getRequiredInput(type);
                }
                else {
                    append("?");
                    if (getTypeKind(type) === "optional") {
                        type = (type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType;
                    }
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
            // Reading the values of a union builds them, so do that only for a tag.
            const values = tagRequired ? type._zod.values : undefined;
            // Zod looks up an explicit `undefined` like a missing tag.
            if (values?.has(undefined)) append(getTagText(Array.from(values).filter(value => value !== undefined)));
            else if (tagRules.has(name) && isAnyInput(type)) append("unknown");
            else appendType(type);
            append(";");
            if (inlineComment) append(` // ${inlineComment}`);
            appendNewLine();
        }
        indent--;
        append("}");
        // A tag like z.string() keeps its own type, so limit it in the same way as for a named object.
        appendTagRules(Array.from(tagRules).filter(([tag, rule]) => {
            const field = getOwn(shape, tag) as z.ZodType | undefined;
            return field && !getTagValues(objectType, tag) && (rule.values || mayAcceptValue(getRequiredInput(field), undefined));
        }));
    }

    function appendTagRules(tagRules: [string, TagRule][]) {
        if (!tagRules.length) return;
        append(` & { ${tagRules.map(([tag, rule]) => getTagProperty(tag, rule)).join(" ")} }`);
    }

    function appendUnionOrIntersectionTypes(types: readonly z.ZodType[], minPrecedence: TypePrecedence, getTagRules?: (type: z.ZodType) => TagRules) {
        let first = true;
        for (const type of types) {
            if (!first) append(minPrecedence === TypePrecedence.Intersection ? " & " : " | ");
            appendType(type, minPrecedence, getTagRules?.(type));
            first = false;
        }
    }

    function appendTupleType(tupleType: z.ZodType) {
        append("[");
        let first = true;
        const tupleDef = tupleType._zod.def as z.core.$ZodTupleDef;
        const items = tupleDef.items as z.ZodType[];
        // An input can only leave out slots at the end, so a slot before a required one is required too. When a slot
        // from there on supplies a value, Zod parses `undefined` for the slots that are left out, and exactOptional
        // rejects that.
        let omittable = items.length;
        let dropped = true;
        while (omittable > 0 && getOptionalInput(items[omittable - 1])) {
            dropped &&= mayOmitOutput(items[omittable - 1]);
            if (!dropped && !fillsSlot(items[omittable - 1])) break;
            omittable--;
        }
        for (let [index, type] of items.entries()) {
            if (!first) append(", ");
            if (index >= omittable) {
                if (getTypeKind(type) === "optional") {
                    type = (type._zod.def as z.core.$ZodOptionalDef).innerType as z.ZodType;
                }
                appendType(type, TypePrecedence.Object);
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

    // exactOptional passes an explicit `undefined` to its inner schema, which can replace it with a default.
    function addsUndefined(optionalType: z.core.$ZodType): boolean {
        if (!isExactOptional(optionalType)) return true;
        const inner = missingValue((optionalType._zod.def as z.core.$ZodOptionalDef).innerType);
        // The type of an inner schema that keeps `undefined` includes it already.
        return acceptsMissing(inner) && inner !== "undefined";
    }

    // Whether Zod is sure to accept `undefined` for a tuple slot that it cannot drop. Running a default factory, a
    // refinement or a lazy schema could answer more cases, but those are user code, so such a slot counts as rejected.
    function fillsSlot(type: z.core.$ZodType): boolean {
        const def = getTypeDef(type);
        const result = missingValue(type);
        if (result !== "unknown" || def.checks?.length) return acceptsMissing(result);
        switch (def.type) {
            case "optional": case "nullable": case "readonly":
                return fillsSlot(def.innerType);
            case "prefault":
                return acceptsEveryInput(def.innerType);
            case "pipe":
                return getTypeDef(def.out).type === "transform" && fillsSlot(def.in);
        }
        return false;
    }

    // For an absent enumerated key, Zod parses the value undefined. This is
    // different from omitting an object property, notably for exactOptional.
    function recordValueOnMissingInput(type: z.core.$ZodType): MissingValue {
        const def = getTypeDef(type);
        switch (def.type) {
            case "optional": {
                const inner = missingValue(def.innerType);
                // An outer optional wrapper can preserve a default supplied by its inner schema.
                return inner === "defaulted" || isExactOptional(type) ? inner : "undefined";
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

    function appendReadonlyType(readonlyType: z.ZodType, tagRules: TagRules) {
        append(builtInType("Readonly") + "<");
        appendType((readonlyType._zod.def as z.core.$ZodReadonlyDef).innerType as z.ZodType, 0, tagRules);
        append(">");
    }
}
