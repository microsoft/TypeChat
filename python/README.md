# TypeChat

TypeChat is a library that makes it easy to build natural language interfaces using types.

Building natural language interfaces has traditionally been difficult.
These apps often relied on complex decision trees to determine intent and collect the required inputs to take action.
Large language models (LLMs) have made this easier by enabling us to take natural language input from a user and match to intent.
This has introduced its own challenges, including the need to constrain the model's reply for safety,
structure responses from the model for further processing, and ensuring that the reply from the model is valid.
Prompt engineering aims to solve these problems, but comes with a steep learning curve and increased fragility as the prompt increases in size.

TypeChat replaces _prompt engineering_ with _schema engineering_.

Simply define types that represent the intents supported in your natural language application.
That could be as simple as an interface for categorizing sentiment or more complex examples like types for a shopping cart or music application.
For example, to add additional intents to a schema, a developer can add additional types into a discriminated union.
To make schemas hierarchical, a developer can use a "meta-schema" to choose one or more sub-schemas based on user input.

After defining your types, TypeChat takes care of the rest by:

1. Constructing a prompt to the LLM using types.
2. Validating the LLM response conforms to the schema. If the validation fails, repair the non-conforming output through further language model interaction.
3. Summarizing succinctly (without use of a LLM) the instance and confirm that it aligns with user intent.

Types are all you need!

## Getting Started

Install TypeChat:

```sh
pip install typechat
```

See the [Python changelog](https://github.com/microsoft/TypeChat/blob/main/python/CHANGELOG.md)
for notable changes and migration guidance.

To use TypeChat in an existing backend without an interactive chat loop, follow the
[non-interactive Python quickstart](https://microsoft.github.io/TypeChat/docs/python/non-interactive/).
It includes a [standalone sentiment example](https://github.com/microsoft/TypeChat/blob/main/python/examples/sentiment/non_interactive.py) and an async function you can call from application code.

You can also develop TypeChat from source, which needs [Python >=3.11](https://www.python.org/downloads/),
[hatch](https://hatch.pypa.io/1.6/install/), and [Node.js >=24.22.1](https://nodejs.org/en/download):

```sh
git clone https://github.com/microsoft/TypeChat
cd TypeChat/python
hatch shell
npm ci
```

To see TypeChat in action, we recommend exploring the
[TypeChat example projects](https://github.com/microsoft/TypeChat/tree/main/python/examples).
You can try them on your local machine or in a GitHub Codespace.

To learn more about TypeChat, visit the
[documentation](https://microsoft.github.io/TypeChat/docs/python/basic-usage/)
which includes more information on TypeChat and how to get started.

## Translator prompts in 0.3

`await translator.translate(request)` sends the schema and JSON instructions as a
`system` message, then the verbatim request as a `user` message. For a follow-up,
pass earlier messages as `prompt_preamble`: they go between those two messages,
with their original roles and order. A nonempty string preamble is one `user`
message. The translator does not remember earlier turns for you.

To keep the pre-0.3 combined user prompt, construct
`TypeChatJsonTranslator(model, validator, target_type, use_legacy_prompt=True)`.
This keyword-only option keeps existing `_create_request_prompt(self, intent)`
overrides for string requests in the **user** role. For custom multipart legacy
requests, return the text before and after the request from `_get_legacy_prompt_parts(self)`.
For the new default, customize
`_create_system_prompt(self)` with application-owned instructions only. See the
[migration guide](https://microsoft.github.io/TypeChat/docs/python/basic-usage/#prompt-layout-and-migration)
and the [math](https://github.com/microsoft/TypeChat/blob/main/python/examples/math/program.py)
and [health-data](https://github.com/microsoft/TypeChat/blob/main/python/examples/healthData/translator.py) examples.

## Reusing model authentication

`create_language_model` checks `OPENAI_API_KEY` before `AZURE_OPENAI_API_KEY`.
Empty or whitespace-only settings count as unset, so a blank `OPENAI_API_KEY`
falls back to Azure OpenAI when it is configured.

For keyless Azure OpenAI requests, call `create_azure_openai_language_model`
directly with `api_key=None` and a synchronous or asynchronous `token_provider`.
If your app already has a configured asynchronous OpenAI or Azure OpenAI client,
use `create_openai_language_model_from_client` instead.

Both paths reuse your application's authentication without adding SDK
dependencies to TypeChat or requiring new environment variables. See the
[token-provider example](https://microsoft.github.io/TypeChat/docs/python/basic-usage/#using-a-bearer-token-provider)
and [configured-client example](https://microsoft.github.io/TypeChat/docs/python/basic-usage/#reusing-an-already-configured-client)
for ownership, retry, and error behavior.

## Using the Responses API

For new text and image integrations, pass `use_responses_api=True` to any model
factory or to `create_openai_language_model_from_client`. HTTP factories need
the complete Responses endpoint and a model/deployment name; Azure callers
supply that name with the `model` keyword. Configured clients need only
`responses.create` and remain application-owned, without a required SDK
dependency.

Existing calls still use Chat Completions. Endpoint paths do not select an API,
and automatic Responses-to-Chat fallback is deferred. Both APIs preserve
TypeChat's schema validation and bounded repair.

Responses and their output items may omit `status` or set it to `null`. Any
other status must be `completed`. Chat Completions requires string content:
`null` is a provider failure, not an empty string. These failures do not trigger
retries or JSON repair.

See the [Responses API guide](https://microsoft.github.io/TypeChat/docs/python/basic-usage/#using-the-responses-api)
and [minimal HTTP/client example](https://github.com/microsoft/TypeChat/blob/main/python/examples/responses/demo.py).

All four model factories accept a keyword-only `temperature` option. Leaving it
unspecified preserves the defaults: `0.0` for Chat Completions and omission for
Responses. Pass a finite number to send that value with either API, or
`temperature=None` to omit the parameter entirely (not send JSON `null`) and use
the configured client's or service's default.

Support depends on the model and reasoning mode, not the API variant. TypeChat
does not guess capabilities, disable reasoning, or silently retry without a
rejected parameter.

**Responses migration:** TypeChat 0.3.0 and later forward explicit temperatures,
including `0.0`, over HTTP and through configured clients. If you relied on an earlier
source build ignoring this option, remove it or pass `temperature=None` to
avoid changing sampling or sending a parameter your model rejects.
See the [temperature guide](https://microsoft.github.io/TypeChat/docs/python/basic-usage/#configuring-temperature).

## Text and image prompts

Both built-in HTTP models and configured-client adapters accept typed text/image
parts in `PromptSection.content`, with Chat Completions or explicitly selected
Responses. Existing whole-string prompts remain supported without migration.

The following example demonstrates both `model.complete` and translator context;
applications can use either call independently. Supply your own hosted image URL
and already-base64-encoded image data:

```python
from typing_extensions import TypedDict

from typechat import (
    PromptSection,
    Result,
    TypeChatJsonTranslator,
    TypeChatLanguageModel,
    TypeChatValidator,
)


class ImageDescription(TypedDict):
    description: str


async def inspect_images(
    model: TypeChatLanguageModel, image_base64: str
) -> tuple[Result[str], Result[ImageDescription]]:
    context: list[PromptSection] = [
        {"role": "user", "content": [
            {"type": "text", "text": "Use these images as context."},
            {"type": "image_url", "image_url": {"url": "https://example.com/photo.png"}},
            {"type": "image_url", "image_url": {
                "url": f"data:image/png;base64,{image_base64}",
                "detail": "low",
            }},
        ]},
    ]
    text = await model.complete(context)
    translator = TypeChatJsonTranslator(model, TypeChatValidator(ImageDescription), ImageDescription)
    data = await translator.translate("Describe the images.", prompt_preamble=context)
    return text, data
```

The public dictionary types are `TextPromptContent` (`{"type": "text", "text": str}`),
`ImagePromptContent` (`{"type": "image_url", "image_url": ImageUrl}`), and `ImageUrl`
with a required nonempty `url: str` and optional `detail: "auto" | "low" | "high"`.
`PromptContent` is a string or an ordered list of these tagged parts, not a list of
bare strings. Text works in system, user, and assistant messages; images are
supported only in user messages. Malformed input produces a content-free `Failure`
locating the section or part before authentication or dispatch.

Use the same public prompt types for either API. Responses models map tagged
user/system text to `input_text`, assistant text to `output_text`, and images to
`input_image` with a flat `image_url` string and optional `detail`, preserving
order, references, and omitted detail.

`translate` accepts `PromptContent` directly: a string or an ordered list of
tagged text and image parts in one user message. To send several user messages,
pass the earlier ones in `prompt_preamble`. Legacy mode keeps string prompts
unchanged and places its instructions around multipart requests as text parts
in the same user message; the images stay images. Both layouts keep the
original messages during repair.
Successful model completions remain text-only. Authentication, HTTP controls, and
configured-client ownership remain unchanged.

TypeChat only forwards image references: it does not fetch, decode, resize, or
validate image contents. Supported formats (such as PNG, JPEG, or WebP), URL
accessibility, image counts, detail support, and size/resolution limits depend on
your provider and model. No image-processing or provider SDK dependency is added.
See [text and image usage](https://microsoft.github.io/TypeChat/docs/python/basic-usage/#text-and-image-prompts)
for the complete prompt type definitions and limitations.

## Schema names

Use class, type alias, and type parameter names that can be declared and
referenced in a TypeScript module. For example, use `LineItem` instead of
`Line-Item` for a `TypedDict` name. JSON keys such as `"part-number"` do not
need to change. Invalid names appear in `TypeScriptSchemaConversionResult.errors`
and cause `TypeChatJsonTranslator` construction to raise `ValueError` by default.

You can still name an application type or parameter `Record` or `Array`.
Where that name hides a built-in, TypeChat qualifies only the built-in.
For example, `dict[str, Record]` becomes `globalThis.Record<string, Record>`.
This affects the prompt, not Pydantic validation.

## Documenting schema fields

Trailing Python comments on directly declared `TypedDict` and dataclass fields become
documentation in the generated TypeScript schema:

```python
from typing import Annotated
from typing_extensions import Doc, TypedDict

class Point(TypedDict):
    x: int  # X-coordinate
    y: Annotated[int, Doc("Y-coordinate")]  # Explicit documentation takes precedence.
```

Explicit `Annotated` documentation, supplied through `Doc` or a string, takes precedence
over an inline comment, including when that explicit documentation is empty.
Comments are recognized using Python's tokenizer, so `#` inside a string literal is not
treated as documentation. For multiline field declarations, put the comment on the final line.
`# type: ignore` directives, including those with bracketed error codes, are not treated
as field documentation.

Source inspection is read-only and supports nested class definitions with multiline strings.
If source is unavailable, such as for dynamically created types or deployments without source files,
conversion continues using the type annotations
and explicit documentation without inline comments. If available source cannot be parsed,
the problem is reported in `TypeScriptSchemaConversionResult.errors` rather than silently
discarding the comments.

## String-valued enums

Use an `Enum` or `StrEnum` with string values to constrain a field to named choices.

```python
from enum import Enum
from typing_extensions import TypedDict

class Status(Enum):
    PENDING = "in progress"
    COMPLETE = "done"

class Ticket(TypedDict):
    status: Status
```

The prompt schema declares `type Status = "in progress" | "done"`. A JSON response
like `{"status": "in progress"}` validates to a ticket whose status is
`Status.PENDING`. Aliases contribute one entry per distinct value. The enum
must have at least one member and all values must be strings.

For `dict[Status, int]`, the schema allows any subset of the serialized keys.
For example, `{}` and `{"in progress": 1}` are valid. The member name
`{"PENDING": 1}` is rejected.

## Read-only TypedDict fields

`ReadOnly` affects mutation, not JSON input. TypeChat keeps the field's type
and requiredness without adding a TypeScript `readonly` modifier. When an
inherited read-only field changes type or becomes optional, the schema uses
`Omit` to remove the inherited field before declaring the child's version.
This changes neither Pydantic validation nor the dictionary returned to the caller.

TypeChat specializes each generic base separately. If two bases specialize the
same read-only field differently, the later base's type applies unless the
child redeclares the field.

When a child reuses a base's `TypeVar`, TypeChat checks the child's source to
distinguish a redeclared `ReadOnly[T]` from an inherited one. Without source,
TypeChat uses the child's binding if the child binds all the field's type
variables. Use a distinct `TypeVar` in the child to avoid this ambiguity.

Runtime validation requires a Pydantic version that supports `ReadOnly`.
Pydantic can lose an inherited generic argument or bind a shared `TypeVar`
to the child even when the prompt schema uses the base's type. To enforce
a concrete type, redeclare the key on the child, for example `value: ReadOnly[int]`.

## Dataclass constructor inputs

The prompt schema omits `field(init=False)` fields with neither a default nor a
default factory, including inherited fields. TypeChat does not resolve their
annotations or translate generic arguments used only by those fields, even when
passed through mutually recursive dataclasses. For example, `__post_init__` can
compute a date from an input string. Defaulted and factory-backed fields remain
optional, and types used by inputs must still resolve and be supported.

The prompt uses a subclass's own annotations for inherited inputs. If you
narrow a field, decorate the subclass with `@dataclass` too; otherwise
Pydantic may still validate against the base field's type. If the new type cannot
extend the inherited one, the schema removes the inherited property with `Omit`.

When multiple dataclass bases declare the same input, the schema follows the
field selected by `@dataclass`. It uses `Omit` to remove incompatible inherited
properties, including an alias for `Never` when the selected field is `Any`.

Dataclass `InitVar[T]` constructor inputs appear in the prompt schema using `T`,
including inherited inputs. `ClassVar` annotations are not constructor inputs.
When a constructor input involving `InitVar` is redeclared or shared by multiple bases,
the schema uses TypeScript's built-in `Omit` utility to project out the inherited
property and redeclare the winning constructor type. Pydantic validation and
the returned Python class remain unchanged.

Unsupported constructor exclusions and required-to-optional changes still produce
explicit conversion errors. When inheritance requires the `Omit` utility, avoid
naming an application schema type or the projected interface's type parameter `Omit`;
those collisions are reported as errors too.

## Accessing failed output

`Failure` retains its existing `message` and can also carry an unvalidated `value: object` and
`response_text: str | None`. Validators return the rejected input in `value`; translators also retain
the original model text, including when it is not valid JSON:

```python
from typechat import Failure

result = await translator.translate(request)
if isinstance(result, Failure):
    if result.has_value:
        rejected = result.value
        # Validate or repair this value before treating it as the target type.
    original_response = result.response_text
```

Check `has_value` before using `value`. It distinguishes unavailable data from a rejected `None`,
`False`, `0`, or empty string. An unavailable value is represented by an internal missing-value marker,
not `None`. Custom validators can supply their own payloads using
`Failure(message, value=rejected, response_text=text)`, and the translator preserves those payloads.
`Failure(message)` remains valid, and payload fields are omitted from its representation.
Use `isinstance` with `Success` or `Failure` to distinguish outcomes, not the presence of `value`.

On final failure, automatic repair retains the latest rejected candidate and available response text,
not a full attempt history. If a repair response cannot be parsed, `value` can come from an earlier
attempt than `response_text`. An initial network failure has no candidate value.

The translator treats JSON numbers that overflow to infinity (for example, `1e400` in a nested
array) as parse failures before validation. They share the usual single repair attempt with
malformed JSON and validation errors. This does not change finite rounding, Python integers,
or strings such as `"1e400"`.

Rejected values and response text may contain sensitive output. Do not log or serialize them blindly.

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
