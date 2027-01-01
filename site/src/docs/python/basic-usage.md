---
layout: doc-page
title: Basic Python Usage
---

For a runnable example without a chat loop and guidance on backend integration, start with the
[non-interactive Python quickstart](/docs/python/non-interactive/).

TypeChat is currently a small library, so we can get a solid understanding
just by going through the following example:

```py
import asyncio
import sys

from dotenv import dotenv_values
from typechat import (Failure, TypeChatJsonTranslator, TypeChatValidator,
                      create_language_model, process_requests)

import schema as sentiment  # See below for what's in schema.py.

async def main():
    env_vals = dotenv_values()
    model = create_language_model(env_vals)
    validator = TypeChatValidator(sentiment.Sentiment)
    translator = TypeChatJsonTranslator(model, validator, sentiment.Sentiment)

    async def request_handler(message: str):
        result = await translator.translate(message)
        if isinstance(result, Failure):
            print(result.message)
        else:
            result = result.value
            print(f"The sentiment is {result['sentiment']}")

    filename = sys.argv[1] if len(sys.argv) == 2 else None
    await process_requests("😀> ", filename, request_handler)

asyncio.run(main())
```

Let's break it down step-by-step.

## Providing a Model

TypeChat can be used with any language model.
As long as you have a class with the following shape...

```py
class TypeChatLanguageModel(Protocol):

    async def complete(self, prompt: str | list[PromptSection]) -> Result[str]:
        """
        Represents a AI language model that can complete prompts.

        TypeChat uses an implementation of this protocol to communicate
        with an AI service that can translate natural language requests to JSON
        instances according to a provided schema.
        The `create_language_model` function can create an instance.
        """
        ...
```

then you should be able to try TypeChat out with such a model.

The key thing here is providing a `complete` method.
`complete` is just a function that takes a `string` and eventually returns a
string (wrapped in a `Result`) if all goes well.

For convenience, TypeChat provides two functions out of the box to connect to
the OpenAI API and Azure's OpenAI Services.
You can call these directly.

```py
def create_openai_language_model(
    api_key: str,
    model: str,
    endpoint: str | None = None,
    org: str = "",
    *,
    use_responses_api: bool = False,
    temperature: float | None = ...,
):
    ...

def create_azure_openai_language_model(
    api_key: str | None,
    endpoint: str,
    *,
    token_provider: TokenProvider | None = None,
    use_responses_api: bool = False,
    model: str | None = None,
    temperature: float | None = ...,
): ...
```

For even more convenience, TypeChat also provides a function to infer whether
you're using OpenAI or Azure OpenAI.

```py
def create_language_model(
    vals: dict[str, str | None],
    *,
    use_responses_api: bool = False,
    model: str | None = None,
    temperature: float | None = ...,
) -> TypeChatLanguageModel: ...
```

`create_language_model` uses the API keys in the settings you pass it. For Chat Completions,
configure one provider:

- **OpenAI:** Set `OPENAI_API_KEY` and `OPENAI_MODEL`. The `model` keyword argument
  overrides `OPENAI_MODEL`. If `OPENAI_ENDPOINT` is missing, empty, or whitespace-only,
  requests go to `https://api.openai.com/v1/chat/completions`.
- **Azure OpenAI:** Set `AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_ENDPOINT` to your
  Azure key and full deployment URL.

If both providers are configured, OpenAI takes precedence.
Empty or whitespace-only settings count as unset; `create_language_model` passes nonblank
values through without trimming them.
The [Responses API](#using-the-responses-api) requires an explicit endpoint and model or deployment name.

<h4 id="using-a-bearer-token-provider">Using a bearer-token provider</h4>

For keyless Azure OpenAI access, call `create_azure_openai_language_model` directly.
You can read the endpoint from the environment, but pass your application's
`token_provider` in code and use `api_key=None`. The provider can return a token
string or an awaitable that resolves to one:

```py
import os

from typechat import create_azure_openai_language_model

endpoint = os.environ.get("AZURE_OPENAI_ENDPOINT")
if not endpoint:
    raise ValueError("Missing environment variable AZURE_OPENAI_ENDPOINT.")

model = create_azure_openai_language_model(
    api_key=None,
    endpoint=endpoint,
    token_provider=token_provider,
)
```

The endpoint is the full deployment Chat Completions URL, including its
`api-version` query parameter. The provider is called for every HTTP attempt,
including retries, and this authentication path sends only an `Authorization:
Bearer ...` header, not an `api-key` header. The provider owns credential
acquisition, caching, renewal, and cleanup. TypeChat does not cache tokens or
require an Azure Identity dependency.

API keys and token providers are mutually exclusive. Return the raw token without
a `Bearer ` prefix. Non-string/empty tokens and tokens containing whitespace,
control characters, or non-ASCII characters produce a fixed, credential-free
`Failure` before an authorization header is constructed or a request is sent. Provider exceptions use the
existing HTTP model retry/failure behavior; cancellation propagates.

Synchronous providers execute on the event-loop thread and should be nonblocking.
Prefer an asynchronous provider for network I/O. For an existing thread-safe
`blocking_token_provider` that returns a token string, offload it explicitly:

```py
import asyncio

async def token_provider() -> str:
    return await asyncio.to_thread(blocking_token_provider)
```

Pass this wrapper as `token_provider` to the factory. The blocking provider owns
its I/O timeouts and thread safety; cancelling the wrapper does not forcibly stop
work already running in the thread. The model's HTTP timeout does not bound token
acquisition. Do not offload providers that create loop-bound futures or otherwise
require the running event loop: pass those directly and return their awaitable.
TypeChat does not automatically move synchronous providers to a worker thread.

`AZURE_OPENAI_API_KEY=identity` passes the literal string `identity` as the API key.

<h4 id="reusing-an-already-configured-client">Reusing an already configured client</h4>

If your application already has an `AsyncOpenAI`, `AsyncAzureOpenAI`, or
compatible asynchronous Chat Completions client, adapt that instance directly:

```py
from typechat import create_openai_language_model_from_client

model = create_openai_language_model_from_client(
    openai_client,
    model="my-model-or-azure-deployment",
)
```

The adapter uses `client.chat.completions.create` and reads
`choices[0].message.content`. It requires no environment variables and adds no
SDK dependency to TypeChat. It sends TypeChat's prompt sections with
`n=1` and `stream=False`; the caller supplies the model or Azure deployment name.
Temperature defaults to `0.0` and can be configured or omitted as described below.

Your client's endpoint, API version, authentication, retries, and timeouts
remain configured by your application. TypeChat does not reconfigure or close
the client, or add another retry/timeout layer. Client exceptions and
cancellation propagate unchanged. Missing choices or text produce a `Failure`.
These are the default Chat Completions settings. To use the client's Responses
API instead, select it explicitly as shown below.

Pass either model to `TypeChatJsonTranslator` as usual. Schema generation,
validation, and repair behavior remain unchanged.

<h4 id="using-the-responses-api">Using the Responses API</h4>

For new text and image integrations, select Responses explicitly with
`use_responses_api=True`. All existing calls still default to Chat Completions;
the OpenAI factory's omitted endpoint still resolves to
`https://api.openai.com/v1/chat/completions`. No API is inferred from a URL.

The HTTP path requires the **complete Responses destination** and an explicit
model or deployment name:

```py
from typechat import create_openai_language_model

async with create_openai_language_model(
    api_key,
    model="my-model",
    endpoint="https://api.openai.com/v1/responses",
    use_responses_api=True,
) as model:
    translator = TypeChatJsonTranslator(model, validator, target_type)
    result = await translator.translate("Classify this request")
```

For Azure, use `create_azure_openai_language_model` with
`use_responses_api=True` and `model="my-deployment"`. Either an API key or the
existing `api_key=None, token_provider=token_provider` authentication works.
Supply the exact Responses URL supported by your Azure resource and API
version. OpenAI-compatible routes, Azure deployment-scoped/query-versioned
routes, and opaque proxy destinations are passed through without rewriting
paths, queries, or model names. Not every provider or Azure API version
supports Responses; TypeChat does not probe endpoint capabilities.

`create_language_model(settings, use_responses_api=True)` uses the existing
`OPENAI_ENDPOINT`, `OPENAI_MODEL`, and API-key/organization settings.
For Azure, use the existing `AZURE_OPENAI_ENDPOINT` and API key and pass
`model="my-deployment"` explicitly. The optional `model` keyword also overrides
`OPENAI_MODEL`; no new environment-variable names are required.

To reuse a configured asynchronous Responses client:

```py
from typechat import create_openai_language_model_from_client

model = create_openai_language_model_from_client(
    openai_client,
    model="my-model-or-azure-deployment",
    use_responses_api=True,
)
translator = TypeChatJsonTranslator(model, validator, target_type)
result = await translator.translate("Classify this request")
```

The exported structural `ResponsesClient` protocol requires only
`client.responses.create`; a Chat-only client still needs only the unchanged
`ChatCompletionClient` contract in default mode. No SDK import or TypeChat
environment configuration is needed. The supplied instance owns authentication,
base URL, API version, transport limits, retries, and cleanup. Exceptions and
cancellation propagate unchanged; TypeChat adds no client retries or timeouts.

Both paths send `input`, `model`, and `stream=False`, not `messages` or `n`.
They omit `temperature` unless you [set a numeric value](#configuring-temperature).

String prompts and tagged text parts work in
system/user/assistant sections; image parts work only in user sections. Use the
same public `text` and `image_url` prompt types shown in
[text and image prompts](#text-and-image-prompts). Responses models map user/system
text to `input_text`, assistant text to `output_text`, and images to `input_image`,
flattening the image reference to `image_url` and preserving optional `detail`,
message/part order, and caller-owned data. They validate prompts before
authentication or dispatch. Tools, streaming, and remote conversation-state
management remain outside this integration.

Responses must have a canonical envelope and assistant messages. For compatible
providers, the response and its output items may omit `status` or set it to
`null`. Any non-null status must be `completed`. A non-null `error` or
`incomplete_details` still fails the request even without a status.
Ordered `output_text` parts are concatenated; known reasoning items
do not contribute text. An explicitly empty text string is allowed, but missing
or malformed content, refusals/blocking, incomplete/failed/nonterminal responses,
and unsupported output (including tool calls) return a fixed, payload-free
`Failure`, even alongside partial text. A client's convenience `output_text`
property cannot bypass these checks. A successful model completion still goes
through TypeChat's normal JSON/schema validation and bounded repair.

HTTP models retain three retries, a one-second retry pause, a ten-second timeout,
and a 100 MiB response limit by default, including incremental response-size
checks. These controls remain configurable. Token providers run afresh on each
attempt; cancellation propagates. HTTP failures do not expose raw provider
payloads. Malformed provider replies do not cause a retry or a JSON repair.
In Chat Completions, `message.content` must be a string. An empty string is
text, but an explicit `null` now returns a `Failure` instead of empty text.
A reply that reports content filtering or a refusal (`finish_reason: "content_filter"`,
a nonempty `message.refusal`, or filtered `content_filter_results` or `prompt_filter_results`)
also returns a fixed, payload-free `Failure` without a JSON repair, even alongside text.

Automatic Responses-to-Chat fallback is deferred: there is no switch, URL
inference, capability cache, or extra fallback request. Keep using default Chat
Completions mode for services that do not support Responses.

See the [runnable Responses example](https://github.com/microsoft/TypeChat/blob/main/python/examples/responses/demo.py)
for a standalone HTTP call and a function accepting an application-owned client.

<h4 id="http-retries">HTTP retries</h4>

For Chat Completions and Responses, built-in HTTP models retry transport failures
and HTTP 429, 500, 502, 503, and 504 up to `max_retry_attempts` times after the
initial request (default: 3). Configured clients manage their own retries.

On those responses, `Retry-After` can specify whole seconds (one or more ASCII
digits) or an HTTP-date (IMF-fixdate, RFC 850, or asctime). Only surrounding
spaces and horizontal tabs are ignored. Dates must have a matching weekday and a
year of 1900 or later. RFC 850 dates cannot be more than 50 years ahead.
Only recorded leap seconds at `23:59:60` UTC are accepted.

`0` or a current or past date means no wait. Each header delay is capped
independently at `retry_pause_seconds * max_retry_attempts` (3 seconds by default).
For transport failures or missing or invalid headers (such as `0.5` or `10abc`),
the delay is `retry_pause_seconds` (1 second by default).

<h4 id="configuring-temperature">Configuring temperature</h4>

All four model factories accept a keyword-only `temperature` option for either
Chat Completions or Responses. Leaving it unspecified preserves the defaults:
`0.0` for Chat Completions and omission for Responses. Pass a finite number to
send that value, or `None` to omit the field entirely (not send JSON `null`) and
use the configured client's or service's default:

```py
model = create_azure_openai_language_model(
    api_key=None,
    endpoint=chat_completions_endpoint,
    token_provider=token_provider,
    temperature=None,
)

model = create_openai_language_model_from_client(
    openai_client,
    model="my-model-or-azure-deployment",
    use_responses_api=True,
    temperature=0.0,
)
```

Temperature support depends on the model and reasoning mode, not on the API
variant. For example, OpenAI documents
[model-specific sampling restrictions](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-5.2)
for GPT-5.2. Configure the option for your deployment. Omission supports models
that reject explicit sampling parameters, including those that cannot disable
reasoning; it does not mean temperature zero.

Non-finite or non-numeric values are rejected when constructing the model. The
provider determines which finite values it accepts. TypeChat does not change
reasoning effort, infer capabilities from names, switch APIs, or silently retry
after removing a rejected temperature. Other client settings, ownership,
authentication, retries, validation, and repair remain unchanged.

**Responses migration:** Source builds before [#551](https://github.com/microsoft/TypeChat/pull/551)
ignored `temperature` for Responses. Since TypeChat 0.3.0, the HTTP and
configured-client adapters send explicit numbers, including `0.0`. A provider
may sample differently or reject the request. If you relied on omission, remove
the argument or pass `temperature=None`. For Chat Completions, leaving out the
argument still sends `0.0`; pass `temperature=None` to omit the field.

#### Using OpenAI-compatible gateways

TypeChat works with any service that exposes the OpenAI Chat Completions API.
To use a gateway, point `create_openai_language_model` at its Chat Completions
URL via the `endpoint` argument.

The examples below use a fictional Adatum gateway at `api.adatum.com`, not a live
service. Replace the URL with your gateway's Chat Completions URL and use that
gateway's API key and model name:

```py
model = create_openai_language_model(
    api_key, model, endpoint="https://api.adatum.com/v1/chat/completions"
)
```

With `create_language_model`, set the `OPENAI_ENDPOINT` environment variable to
the gateway's Chat Completions URL alongside `OPENAI_API_KEY` and
`OPENAI_MODEL`:

```
OPENAI_API_KEY=<your API key>
OPENAI_MODEL=<model name>
OPENAI_ENDPOINT=https://api.adatum.com/v1/chat/completions
```

The HTTP models returned by `create_language_model`,
`create_openai_language_model`, and `create_azure_openai_language_model` have a
few writable attributes you might find useful:

- `max_retry_attempts`: maximum retries after the initial request
- `retry_pause_seconds`: pause in seconds unless a valid `Retry-After` overrides it
- `timeout_seconds`
- `max_response_bytes`

Though note that these are unstable.

Regardless of how you decide to construct your model, it is important to avoid committing credentials directly in source.
One way to make this work between production and development environments is to use a `.env` file in development, and specify that `.env` in your `.gitignore`.
You can use a library like [`python-dotenv`](https://pypi.org/project/python-dotenv/) to help load these up.

```py
from dotenv import load_dotenv
load_dotenv()

// ...

import typechat
model = typechat.create_language_model(os.environ)
```

<h2 id="text-and-image-prompts">Text and image prompts</h2>

The HTTP models and configured-client adapters accept image references alongside
text in both Chat Completions and explicitly selected Responses mode. Use
`model.complete` for text output, or supply image context through the translator's
existing `prompt_preamble` for validated data.
The calls below demonstrate both interfaces; an application can use either
independently. Replace the hosted URL with your own and pass already-base64-encoded
image data:

```py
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

These are ordinary dictionaries, with the following public types exported by
`typechat`:

```py
from typing_extensions import Literal, NotRequired, TypeAlias, TypedDict

class TextPromptContent(TypedDict):
    type: Literal["text"]
    text: str

class ImageUrl(TypedDict):
    url: str
    detail: NotRequired[Literal["auto", "low", "high"]]

class ImagePromptContent(TypedDict):
    type: Literal["image_url"]
    image_url: ImageUrl

PromptContent: TypeAlias = str | list[TextPromptContent | ImagePromptContent]

class PromptSection(TypedDict):
    role: Literal["system", "user", "assistant"]
    content: PromptContent
```

Whole-string content still works in every role. Lists must contain tagged
`text` or `image_url` dictionaries, not bare strings. Tagged text is supported
in system, user, and assistant messages; images are supported only in user
messages. Image references must be nonempty strings. Omit `detail` to leave it
unspecified, or use `auto`, `low`, or `high`. The models preserve message and part
ordering, exact URL/data-URL strings, and caller-owned dictionaries. Malformed
or unsupported input returns a `Failure` identifying the section or part without
echoing its content, before resolving a token or dispatching a request.

These public types are shared by both APIs; callers do not construct Responses
wire-format parts. In Responses mode, tagged `text` becomes `input_text` for
user/system messages or `output_text` for assistant messages. Tagged `image_url`
becomes `input_image` with the original reference in a flat
`image_url` field. Supplied `detail` moves alongside it; omitted detail remains
omitted. Images are never flattened into text, including during translator repair.

The current request can be a string or an ordered list of text and image parts:

```py
result = await translator.translate([
    {"type": "text", "text": "Describe this image."},
    {"type": "image_url", "image_url": {"url": "https://adatum.com/photo.png"}},
])
```

The list is **one user message**. For several messages, pass earlier ones as
role-tagged sections in `prompt_preamble`, not as parts of the current request.
Both [prompt layouts](#prompt-layout-and-migration) preserve images in either
position, including during repair. Model completions remain text-only; schema
generation and strict result validation are unchanged.

Supply a provider/model that supports images and follow its supported file formats
(for example PNG, JPEG, or WebP), accessible-URL requirements, image-count limits,
and encoded-payload, resolution, and size limits. TypeChat validates reference
structure only. It never fetches, decodes, resizes, or validates image bytes and
does not add image generation, audio/video, or streaming.
No new dependency is required. Existing API-key/token-provider authentication,
HTTP retries/timeouts/response-size limits, and caller-owned SDK configuration and
lifecycle remain unchanged. Custom models must handle the prompt parts they accept.

For a separate application example, see the
[contributed TypeScript image example](https://github.com/microsoft/TypeChat/pull/258).

## Defining and Loading the Schema

TypeChat describes types to language models to help guide their responses.
To do so, all we have to do is define either a [`@dataclass`](https://docs.python.org/3/library/dataclasses.html) or a [`TypedDict`](https://typing.readthedocs.io/en/latest/spec/typeddict.html) class to describe the response we're expecting.
Here's what our schema file `schema.py` look like:

```py
from dataclasses import dataclass
from typing import Literal

@dataclass
class Sentiment:
    """
    The following is a schema definition for determining the sentiment of a some user input.
    """

    sentiment: Literal["negative", "neutral", "positive"]
```

Here, we're saying that the `sentiment` attribute has to be one of three possible strings: `negative`, `neutral`, or `positive`.
We did this with [the `typing.Literal` hint](https://docs.python.org/3/library/typing.html#typing.Literal).

We defined `Sentiment` as a `@dataclass` so we could have all of the conveniences of standard Python objects - for example, to access the `sentiment` attribute, we can just write `value.sentiment`.
If we declared `Sentiment` as a `TypedDict`, TypeChat would provide us with a `dict`.
That would mean that to access the value of `sentiment`, we would have to write `value["sentiment"]`.

Both [the built-in `typing` module](https://docs.python.org/3/library/typing.html) and [`typing_extensions`](https://pypi.org/project/typing-extensions/) are supported.
On Python 3.11, however, import `TypedDict` from `typing_extensions`: Pydantic requires it instead of `typing.TypedDict` on Python versions earlier than 3.12.
`Annotated` and `Literal` can still be imported from `typing`.

Here is a complete `TypedDict` version of `schema.py`, with a `Doc` description for the field:

```py
from typing import Annotated, Literal
from typing_extensions import Doc, TypedDict

class Sentiment(TypedDict):
    sentiment: Annotated[
        Literal["negative", "neutral", "positive"],
        Doc("The sentiment of the user input."),
    ]
```

Or use a plain string for the same field description:

```py
from typing import Annotated, Literal
from typing_extensions import TypedDict

class Sentiment(TypedDict):
    sentiment: Annotated[
        Literal["negative", "neutral", "positive"],
        "The sentiment of the user input.",
    ]
```

Either `Doc` or a plain string in `Annotated` supplies documentation to the generated TypeScript schema.
Trailing inline comments on directly declared `TypedDict` and dataclass fields also supply schema documentation when their Python source is available.
Explicit `Annotated` documentation takes precedence over inline comments, even when that explicit documentation is empty.
If source is unavailable, conversion still uses the type annotations and explicit documentation, but cannot include inline comments.

`ReadOnly` on a `TypedDict` item restricts mutation, not JSON input. For example,
`ReadOnly[NotRequired[str]]` becomes an optional `string` property. TypeChat
uses the effective requiredness of inherited keys and specializes each generic
base separately. If two bases specialize the same read-only field differently,
the later base's type applies unless the child redeclares the field.
If a read-only field changes type or becomes optional, the generated interface
uses TypeScript's `Omit` to remove the inherited field and declare the child's
version. This does not change runtime validation or enforce immutability.

When a child reuses a base's `TypeVar`, TypeChat checks the child's source to
distinguish a redeclared `ReadOnly[T]` from an inherited one. Without source,
TypeChat uses the child's binding if the child binds all the field's type
variables. Use a distinct `TypeVar` in the child to avoid this ambiguity.

Runtime validation requires a Pydantic version that supports `ReadOnly`.
Pydantic can lose an inherited generic argument or bind a shared `TypeVar`
to the child even when the prompt schema uses the base's type. To enforce
a concrete type, redeclare the key on the child, for example `value: ReadOnly[int]`.

[`typing.NewType`](https://docs.python.org/3/library/typing.html#typing.NewType) (and `typing_extensions.NewType`) is also supported.
TypeChat converts a NewType through its `__supertype__`, so the TypeScript schema uses the underlying JSON type: `NewType("UserId", str)` becomes `string`, and a NewType built on another NewType follows the chain.
Runtime validation still uses the declared Python type; NewType itself does not add checks beyond that underlying type.

A dictionary whose keys are string literals lists those keys in the schema:
`dict[Literal["small", "large"], int]` becomes `globalThis.Partial<Record<"small" | "large", number>>`.
`Partial` is there because validation accepts a dictionary that leaves some of the keys out.

Class, alias, and type parameter names must work as TypeScript type names.
For example, `TypedDict("LineItem", {"part-number": int})` can use a hyphen
in the JSON key but not in the type name. Invalid names are reported during
schema conversion, before a translator calls the model. If you name a type or
parameter `Record` or `Array`, TypeChat uses `globalThis.Record` or
`globalThis.Array` for the built-in type where needed.

TypeChat omits dataclass fields declared with `field(init=False)` and no default or
default factory, including inherited fields. Their annotations and generic arguments
used only by those fields need no TypeScript representation, even when passed
through mutually recursive dataclasses. Defaulted and factory-backed fields remain
optional.

The prompt uses a subclass's own annotations for inherited inputs. If you
narrow a field, decorate the subclass with `@dataclass` too; otherwise
Pydantic may still validate against the base field's type. If the new type cannot
extend the inherited one, the schema removes the inherited property with `Omit`.

Dataclass `InitVar[T]` constructor inputs are included in the prompt schema as `T`;
`ClassVar` annotations are excluded. When an `InitVar` constructor input is redeclared
or shared by multiple bases,
TypeChat uses TypeScript's built-in `Omit` utility to project the affected properties
out of the base interfaces and redeclare the winning constructor types. This does
not change Pydantic validation or the returned Python class. Unsupported constructor
exclusions and required-to-optional changes still report conversion errors, as does
an application schema type or projected interface's type parameter named `Omit` when
the projection needs that built-in utility.

## Creating a Validator

A validator really has two jobs generating a textual schema for language models, and making sure any data fits a given shape.
The built-in validator looks roughly like this:

```py
class TypeChatValidator(Generic[T]):
    """
    Validates an object against a given Python type.
    """

    def __init__(self, py_type: type[T]):
        """
        Args:

            py_type: The schema type to validate against.
        """
        ...

    def validate_object(self, obj: object) -> Result[T]:
        """
        Validates the given Python object according to the associated schema type.

        Returns a `Success[T]` object containing the object if validation was successful.
        Otherwise, returns a `Failure` with an error message and the rejected object in `value`.
        """
        ...
```

To construct a validator, we just have to pass in the type we defined:

```py
import schema as sentiment
validator = TypeChatValidator(sentiment.Sentiment)
```

## Creating a JSON Translator

A `TypeChatJsonTranslator` brings all these concepts together.
A translator takes a language model, a validator, and our expected type, and
provides a way to translate some user input into objects following our schema.
To do so, it crafts a prompt based on the schema, reaches out to the model,
parses out JSON data, and attempts validation.
Optionally, it will craft repair prompts and retry if validation fails.

```py
translator = TypeChatJsonTranslator(model, validator, sentiment.Sentiment)
```

When we are ready to translate a user request, we can call the `translate`
method.

```py
result = await translator.translate("Hello world! 🙂")
```

<h3 id="prompt-layout-and-migration">Prompt layout and migration</h3>

In Python 0.3 the translator builds a `system` message with the application
schema, translation instructions, and JSON formatting rules. It then passes
through any `prompt_preamble` and sends the current request **once, unchanged**
as a `user` message. For example:

```py
from typechat import PromptSection

history: list[PromptSection] = [
    {"role": "user", "content": "I liked it."},
    {"role": "assistant", "content": '{"sentiment": "positive"}'},
]
result = await translator.translate("Actually, I didn't like it.", prompt_preamble=history)
```

The roles here are `system`, `user`, `assistant`, `user`. History is
application-managed; omitting it starts an independent request. A nonempty
string preamble becomes one `user` message. Message lists retain their roles,
order, and content. Only label application-owned instructions as `system`;
the translator does not relabel or sanitize a caller's role assignments.

**Existing custom prompts:** To retain the old layout (preamble, then one
combined schema/request `user` message), select it explicitly:

```py
translator = TypeChatJsonTranslator(model, validator, sentiment.Sentiment, use_legacy_prompt=True)
```

For strings, the keyword-only option also preserves subclasses' `_create_request_prompt(self, intent)`.
For multipart requests, legacy mode wraps the original parts with opening and
closing text parts in the same `user` message. To customize those strings,
override `_get_legacy_prompt_parts(self) -> tuple[str, str]`. A subclass with
only the old text hook must either provide this framing or keep passing a
string request with images in the preamble. It is never handed a stringified image.
To migrate a subclass, override `_create_system_prompt(self) -> str` instead.
It runs once per turn and takes no request or history. For example, return
`super()._create_system_prompt() + "\nUse the application's approved category names."`.
Keep user data and previous replies out of this hook. A subclass can implement
both hooks to support both layouts. Overriding only the old hook on the default
layout raises a `ValueError` before the model is called; its text is never promoted
to `system` or silently discarded.

Both layouts validate the same way. A repair keeps the original messages and
appends the **raw** rejected `assistant` reply and a `user` diagnostic (customizable
with `_create_repair_prompt(self, validation_error)`). The default limit is one
repair. A final `Failure` may retain a rejected parsed value and the latest
response text, even if the latter could not be parsed.

Model adapters must preserve the roles they receive or report an unsupported
prompt. A provider without system-message support needs explicit legacy mode;
there is no automatic fallback that flattens history. Role separation is not a
guarantee of correct answers, resistance to prompt injection, or authorization
to act on a validated result.

## Creating a "REPL"

TypeChat exports a `process_requests` function that makes it easy to
experiment with TypeChat.
Depending on its second argument, it either creates an interactive command
line (if given `None`), or reads lines from the given a file path.

```ts
async def request_handler(message: str):
    ...

filename = sys.argv[1] if len(sys.argv) == 2 else None
await process_requests("😀> ", filename, request_handler)
```

`process_requests` takes 3 things.
First, there's the prompt string - this is what a user will see before their
own input in interactive scenarios.
You can make this playful.
We like to use emoji here. 😄

Next, we take a text file name.
Input strings will be read from this file one line at a time.
If the file name was `None`, `process_requests` will work on standard input
and provide an interactive prompt (assuming `sys.stdin.isatty()` is true).
By checking `sys.argv`, our script makes our program interactive unless the
person running the program provided an input file as a command line argument
(e.g. `python ./example.py inputFile.txt`).

Finally, there's the request handler.
We'll fill that in next.

## Translating Requests

Our handler receives some user input (the `message` string) each time it's
called.
It's time to pass that string into over to our `translator` object.

```ts
async def request_handler(message: str):
    result = await translator.translate(message)
    if isinstance(result, Failure):
        print(result.message)
    else:
        print(f"The sentiment is {result.value.sentiment}")
```

We're calling the `translate` method on each string and getting a response.
If the built-in HTTP model exhausts its [retries](#http-retries), `result` will be
a `typechat.Failure` and we'll be able to grab a `message` explaining what
went wrong.

In the ideal case, `result` will be a `typechat.Success` and we'll be able to
access our well-typed `value` property!
This will correspond to the type that we passed in when we created our
translator object (i.e. `Sentiment`).

## Accessing Failed Output

A `Failure` can also provide an unvalidated `value: object` and `response_text: str | None`.
Check `has_value` before using `value`; it distinguishes missing data from a rejected `None`,
`False`, `0`, or empty string.

```py
result = await translator.translate(message)
if isinstance(result, Failure):
    original_response = result.response_text
    if result.has_value:
        rejected = result.value
        # Validate or repair this value before using it as a Sentiment.
```

Use `isinstance` with `Success` or `Failure` to distinguish outcomes, not the presence of `value`.
Validators also retain rejected inputs when used directly.
Custom validators can return `Failure(message, value=rejected, response_text=text)`, and the
translator preserves their payloads.
A validation message may show a placeholder such as `<non-JSON bytes>` for intermediate values
that cannot be formatted, while `Failure.value` still holds the original input.

If automatic repair fails, TypeChat retains the latest rejected candidate and available model text,
not a full attempt history. These can refer to different attempts if the repair response could not
be parsed. A network failure before any output has no candidate value. Repair limits and successful
results are unchanged, including Python's existing repair of malformed JSON.
Rejected values and response text may contain sensitive output; do not log or serialize them blindly.

That's it!
You should now have a basic idea of TypeChat's APIs and how to get started
with a new project. 🎉
