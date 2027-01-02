# TypeChat for TypeScript changelog

This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and starts with changes since [0.2.0 on npm](https://www.npmjs.com/package/typechat/v/0.2.0).

## Unreleased

### Added

- Model factories accept a numeric `temperature`. Pass `null` to omit the
  parameter and use the provider's default. TypeChat still sends `0` by default.
  [#551](https://github.com/microsoft/TypeChat/pull/551)
- The Zod schema renderer describes `z.set()` and `z.map()` with typed `Set`
  and `Map` declarations instead of `any`. [#535](https://github.com/microsoft/TypeChat/pull/535)

### Changed

- **Breaking:** To avoid sending invalid TypeScript in prompts, the Zod
  renderer now throws when a top-level name cannot be declared and referenced
  as a type. Previously it emitted the name verbatim. Rename the schema key
  and matching target (for example, `line-item` to `LineItem`). JSON property
  names can stay as they are. [#628](https://github.com/microsoft/TypeChat/pull/628)
- **Breaking:** To separate application instructions from user input, translators
  now send the schema and instructions in a system message. To keep the combined
  0.2 prompt or a `createRequestPrompt` hook for string requests, pass
  `{ promptLayout: "legacy" }`. Otherwise, move instructions to `createSystemPrompt`
  and pass history as a preamble. [#540](https://github.com/microsoft/TypeChat/pull/540)
- **Breaking:** Missing or malformed JSON used to fail immediately. Both
  `schema-first` and `legacy` now make one extra model call by default to
  repair it. Custom `createRepairPrompt` hooks now receive parsing diagnostics
  as well as validation errors. To avoid the extra cost and latency, set
  `translator.attemptRepair = false`. This also disables repair of validation
  failures. [#540](https://github.com/microsoft/TypeChat/pull/540)
- **Breaking:** To avoid sending blank credentials, `createLanguageModel`
  treats whitespace-only settings as unset. A whitespace-only `OPENAI_API_KEY`
  can now select Azure OpenAI instead of OpenAI. If your application requires
  OpenAI, check for a nonblank key before calling the factory.
  [#611](https://github.com/microsoft/TypeChat/pull/611)
- **Breaking:** A Chat Completions reply cut off by the token limit
  (`finish_reason: "length"`) used to succeed with the truncated text, and the
  translator then spent a repair call on the partial JSON. Both HTTP and
  configured-client models now return `REST API response was not completed: length`
  without a repair request, as incomplete Responses output already does. Reported
  usage stays in `metadata` and the partial text in `responseText`. If you relied
  on the repair call, raise the model's output token limit or handle the error.
  [#633](https://github.com/microsoft/TypeChat/pull/633)
- `processRequests` skips whitespace-only input and recognizes `quit` and
  `exit` with surrounding spaces in interactive mode.
  [#615](https://github.com/microsoft/TypeChat/pull/615)
- Built-in HTTP models now accept HTTP dates in `Retry-After`. Use whole
  seconds or a valid HTTP date: values like `10abc` now use `retryPauseMs`
  instead of the numeric prefix. [#604](https://github.com/microsoft/TypeChat/pull/604),
  [#617](https://github.com/microsoft/TypeChat/pull/617)

### Fixed

- Zod schemas named `Record`, `Readonly`, or `Date` no longer shadow built-in
  types in generated declarations. [#628](https://github.com/microsoft/TypeChat/pull/628)
- Incomplete Responses API output now returns an error instead of passing
  partial text to the translator for repair. [#580](https://github.com/microsoft/TypeChat/pull/580)
- Overflowing JSON numbers such as `1e400` now follow the normal repair path.
  Direct TypeScript validation returns an error for non-finite numbers and
  unserializable input. [#554](https://github.com/microsoft/TypeChat/pull/554),
  [#572](https://github.com/microsoft/TypeChat/pull/572)
- The TypeScript validator accepts serialized string enum values, including
  Unicode values. [#471](https://github.com/microsoft/TypeChat/pull/471),
  [#545](https://github.com/microsoft/TypeChat/pull/545)
- Zod prompt schemas preserve nullable values and show partial record keys
  and defaulted fields as optional without running transforms or default factories.
  [#560](https://github.com/microsoft/TypeChat/pull/560), [#573](https://github.com/microsoft/TypeChat/pull/573)
