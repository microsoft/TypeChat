# TypeChat

TypeChat is a library that makes it easy to build natural language interfaces using types.

Building natural language interfaces has traditionally been difficult. These apps often relied on complex decision trees to determine intent and collect the required inputs to take action. Large language models (LLMs) have made this easier by enabling us to take natural language input from a user and match to intent. This has introduced its own challenges including the need to constrain the model's reply for safety, structure responses from the model for further processing, and ensuring that the reply from the model is valid. Prompt engineering aims to solve these problems, but comes with a steep learning curve and increased fragility as the prompt increases in size.

TypeChat replaces _prompt engineering_ with _schema engineering_.

Simply define types that represent the intents supported in your natural language application. That could be as simple as an interface for categorizing sentiment or more complex examples like types for a shopping cart or music application. For example, to add additional intents to a schema, a developer can add additional types into a discriminated union. To make schemas hierarchical, a developer can use a "meta-schema" to choose one or more sub-schemas based on user input.

After defining your types, TypeChat takes care of the rest by:

1. Constructing a prompt to the LLM using types.
2. Validating the LLM response conforms to the schema. If the response is not usable JSON or validation fails, repair the output through one further language model interaction.
3. Summarizing succinctly (without use of a LLM) the instance and confirm that it aligns with user intent.

Types are all you need!

# Getting Started

Requires [Node.js 24.22.1 or newer](https://nodejs.org/en/download).
The development version is pinned in [.nvmrc](../.nvmrc).

Install TypeChat:

```sh
npm install typechat
```

See the [TypeScript changelog](https://github.com/microsoft/TypeChat/blob/main/typescript/CHANGELOG.md)
for notable changes and migration guidance.

TypeChat supports both native ECMAScript modules (ESM) and CommonJS. Use `import`
in an ESM application:

```js
import { createJsonTranslator } from "typechat";
import { createTypeScriptJsonValidator } from "typechat/ts";
```

Or use `require` in a CommonJS application:

```js
const { createJsonTranslator } = require("typechat");
const { createTypeScriptJsonValidator } = require("typechat/ts");
```

The `typechat`, `typechat/ts`, `typechat/zod`, and `typechat/interactive` entry points
select the matching JavaScript build and TypeScript declarations automatically.
Both builds target ES2021 and require Node.js 24.22.1 or newer.

For compatibility with earlier CommonJS-only releases, native ESM default imports
(`import typechat from "typechat"`) and dynamic imports' `.default` properties remain
supported for all four entry points. Default imports also preserve the exported
TypeScript types, such as `typechat.Result<T>`.

You can also build TypeChat from source:

```sh
git clone https://github.com/microsoft/TypeChat
cd TypeChat/typescript
npm install
npm run build
```

The build emits CommonJS JavaScript and declarations in `dist`, and native ESM
JavaScript and declarations in `dist/esm`.

### Translator prompts in 0.3

`createJsonTranslator` sends the schema and JSON output instructions as a system message,
then caller-supplied context in its original roles and order, then the exact request as a user message.
The request can be a string or an ordered array of text and image parts. Each array is one user
message; pass additional messages as the second argument to `translate`. Neither images nor history
belong in `translator.createSystemPrompt()`. `typechat/ts`'s
`createProgramTranslator` describes both the JSON Program to return and the API it may call.

To keep the 0.2 layout or an existing `createRequestPrompt(request)` override, explicitly pass
`{ promptLayout: "legacy" }` as the factory's third argument. Legacy string prompts are unchanged;
multipart requests keep the original parts between two text parts in the same user message.
To customize both kinds, implement `getLegacyPromptParts()` instead of replacing the string-only
`createRequestPrompt`. Validation, repair, and model retry settings
are independent of layout. See the [TypeScript usage and migration examples](https://microsoft.github.io/TypeChat/docs/typescript/basic-usage/).

### Numeric model output

The translator rejects JSON numbers that overflow JavaScript's finite number range,
such as `1e400`, including inside nested objects and arrays. JavaScript parses these
as `Infinity` or `-Infinity`, which would otherwise serialize as `null` during
TypeScript validation. They follow the JSON parse-failure path: one repair attempt
by default, or an immediate failure when `translator.attemptRepair` is `false`.
This does not add arbitrary-precision arithmetic or change JavaScript's normal
rounding of finite numbers.

After installing development dependencies, run the focused offline regressions
from `typescript/`:

```sh
npm run build
node --test tests/numeric-output.test.mjs
```

These tests exercise the real TypeScript validator through both CommonJS and ESM
entry points, including repair exhaustion after a schema error and rejection
before null stripping or application instance validation. Responses are mocked;
this is a parser/repair regression suite, not a model-quality or token-cost benchmark.

### Direct TypeScript validation

When you call `validator.validate(value)` directly, the default TypeScript module
generator rejects non-finite numbers (including nested `NaN` and infinities)
instead of checking them as `null`. Serialization errors such as circular references
and `bigint` values also produce a failed result with a diagnostic in `message` and
the original input in `data`. That input may itself be impossible to serialize.
Direct validation does not call a model or attempt repair.

### Model temperature

The HTTP factories and configured-client adapter accept `temperature` in their
options. Both Chat Completions and Responses retain the default of `0`. Pass a
finite number to send that value, or `null` to omit the parameter entirely:

```ts
import { createLanguageModel } from "typechat";

const model = createLanguageModel(process.env, { temperature: null });
```

Omission uses the service's or configured client's default, not temperature zero.
Support depends on the model and reasoning mode, not simply on which API is used.
TypeChat does not infer capabilities, disable reasoning, or retry a rejected
temperature with a different value. See the
[temperature guide](https://microsoft.github.io/TypeChat/docs/typescript/basic-usage/#configuring-temperature).

### Zod schema names

Use top-level names that TypeScript can declare and reference as types. For
example, pass `{ LineItem: z.object({ "part-number": z.string() }) }` and use
`"LineItem"` as the target name. A top-level name like `"line-item"` makes
`getZodSchemaAsTypeScript()` and the validator's `getSchemaText()` throw.
Object property names can still contain punctuation.

You can name a schema `Record`, `Readonly`, or `Date`. When the name is taken,
TypeChat qualifies the corresponding built-in type (for example,
`globalThis.Record<string, Record>`) and keeps references to your schema intact.

### Zod input properties

The generated TypeScript schema describes the JSON input, before Zod applies
defaults and transforms. For example, `count: z.number().default(1)` becomes
`count?: number`. An optional input remains omittable through `.readonly()` and
`.transform()`, while a required input stays required. Generating the schema
does not run default factories or transforms; validation still uses Zod's output.

Coerced numbers and dates also show the input before coercion: `z.coerce.number()`
becomes ``number | `${number}` `` and `z.coerce.date()` becomes `string | number`,
which is date text or a timestamp in milliseconds. Text like `"nine"` or
`"not a date"` still fails Zod validation. In an intersection, an input is left out
when the other side is known to keep it unchanged, because Zod can't merge the two
results: `z.coerce.number().and(z.unknown())` becomes `number & unknown`. This also
covers the fields of objects, records and named types, but arrays, tuples and some
other cases still show both inputs. A named type keeps its declaration, and the
intersection can refer to a second one that narrows some fields, such as
`EntryParsed` for `Entry`.

### Running the tests

Run the test suite with `npm test`. Package tests verify named and default imports,
both module formats, and their declaration resolution using only the files included
in the npm package.
The test command recursively discovers compiled `*.test.js` suites under `out/`
and runtime `*.test.mjs` suites under `tests/`. Add TypeScript tests under
[test/](https://github.com/microsoft/TypeChat/tree/main/typescript/test) or runtime
tests under [tests/](https://github.com/microsoft/TypeChat/tree/main/typescript/tests);
no manual suite-list update is needed.
Quoted patterns let Node handle discovery consistently across platforms, including
nested directories, without executing helper files or uncompiled TypeScript.

The Zod schema tests also compile their generated TypeScript schema text to check
for syntax errors and unresolved type references.
Node.js CI runs this suite across its Node.js matrix after a clean dependency
installation and workspace build.

### Optional live model tests

Mocked regression tests always run. The separate live API smoke test is skipped
unless `TYPECHAT_LIVE_TESTS` is exactly `1`, even when credentials are available.
Live requests may incur provider charges; do not enable them in ordinary CI.

Configure either `OPENAI_API_KEY` and `OPENAI_MODEL`, or `AZURE_OPENAI_API_KEY`
and `AZURE_OPENAI_ENDPOINT`. Empty or whitespace-only provider settings count as
unset. OpenAI takes precedence if both keys are set.
`OPENAI_ENDPOINT` is optional and supports OpenAI-compatible servers;
an endpoint whose path ends in `/responses` selects the Responses API.
Tests read the process environment directly and do not load `.env` files.

With the desired credentials already configured, enable the live test:

```sh
TYPECHAT_LIVE_TESTS=1 npm test
```

In PowerShell:

```powershell
$env:TYPECHAT_LIVE_TESTS = "1"
npm test
Remove-Item Env:\TYPECHAT_LIVE_TESTS
```

The live suite runs in a separate test process from fetch mocks. It makes one
completion request with a 30-second request timeout, no retries, and a 35-second
test timeout. Missing configuration, request errors, and empty completions fail
the run instead of silently skipping or falling back to mocks. Offline regression
tests exercise this behavior against deterministic loopback HTTP fixtures.

### Schema validation tests

The TypeScript-backed JSON validator checks its schema and target export before a
translator makes its first model request. Schema configuration errors are returned
without asking the model to repair them. This preflight uses the same minimal
TypeScript library as response validation and is cached for the validator's lifetime.
Once a schema passes preflight, invalid model responses continue through the normal
validation and repair flow. Zod and custom validators without schema-only checks keep
their existing instance-validation behavior. The `TypeChatJsonValidator` contract is
unchanged; custom validators can opt in through the exported `typeChatSchemaValidation`
symbol, so existing string-named `validateSchema` methods are not invoked as preflight.
The symbol's runtime value and canonical declaration are shared across the ESM and
CommonJS builds, so validators remain type-compatible and schema preflight also runs
when a validator and translator come from different module formats.

An isolated, private [browser/WASM validator prototype](./experimental/browser/README.md)
tracks [#536](https://github.com/microsoft/TypeChat/issues/536). It requires a separate
install and explicit opt-in; it is not a published or supported browser release.
The normal package and `typechat/ts` continue to use the native Node.js backend.

To see TypeChat in action, we recommend exploring the [TypeChat example projects](https://github.com/microsoft/TypeChat/tree/main/typescript/examples). You can try them on your local machine or in a GitHub Codespace.

To learn more about TypeChat, visit the [documentation](https://microsoft.github.io/TypeChat) which includes more information on TypeChat and how to get started.

## Reusing model authentication

`createLanguageModel` checks `OPENAI_API_KEY` first. If it is missing, empty,
or contains only whitespace, TypeChat uses Azure OpenAI when configured.

For keyless authentication, call `createAzureOpenAILanguageModel` or
`createOpenAILanguageModel` directly with `undefined` for the API key and a
synchronous or asynchronous `tokenProvider` in the options.

For an already configured OpenAI/AzureOpenAI or compatible client, use
`createOpenAILanguageModelFromClient`, optionally with `{ useResponsesApi: true }`.

These paths add no SDK dependency to TypeChat. See the
[token-provider example](https://microsoft.github.io/TypeChat/docs/typescript/basic-usage/#using-a-bearer-token-provider)
and [configured-client example](https://microsoft.github.io/TypeChat/docs/typescript/basic-usage/#reusing-a-configured-client)
for multimodal prompts, network-control ownership, and error behavior.

## Accessing failed output

Failed results include a `message` and may also include `data: unknown` and `responseText: string`.
Validators return the rejected input in `data`. Translators also retain the original model text,
including when that text is not valid JSON:

```ts
const result = await translator.translate(request);
if (!result.success) {
    const rejected: unknown = result.data;
    const originalResponse = result.responseText;
    // Validate or repair the rejected value before treating it as the target type.
}
```

On final failure, automatic repair retains the latest rejected candidate and available response text,
not a full attempt history. If a repair response cannot be parsed, `data` can come from an earlier
attempt than `responseText`. An initial network failure has no candidate data. Successful results,
error messages, and repair limits are unchanged; `getData` still throws on failure.

Use `success` to distinguish successful and failed results, not the presence of `data`.
Custom validators can supply their own failure payloads, which the translator preserves.
To create such a failure, use `error(message, { data, responseText })`; `error(message)` still returns
the original message-only shape. A present `data` property can contain any value, including `null`
or `undefined`, so check property presence when that distinction matters.

Rejected values and response text may contain sensitive output. Do not log them automatically.

## Accessing response metadata

Model and translation results can include optional `metadata` on success and failure,
separate from application data. See the [response metadata guide](https://github.com/microsoft/TypeChat/blob/main/typescript/metadata.md)
for reported token usage, initial and repair response records, and available filtering details.
The guide is also included as `metadata.md` in the npm package.

## Contributing

This project welcomes contributions and suggestions.  Most contributions require you to agree to a
Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us
the rights to use your contribution. For details, visit https://cla.opensource.microsoft.com.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide
a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions
provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).
For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or
contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft 
trademarks or logos is subject to and must follow 
[Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.
Any use of third-party trademarks or logos are subject to those third-party's policies.
