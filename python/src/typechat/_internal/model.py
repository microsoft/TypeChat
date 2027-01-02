import asyncio
import json
import math
import re
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from enum import Enum
from inspect import isawaitable
from types import TracebackType
from typing_extensions import (
    AsyncContextManager, Literal, NotRequired, Protocol, Self, TypeAlias, TypedDict, cast, override,
)

from typechat._internal.result import Failure, Result, Success

import httpx

class TextPromptContent(TypedDict):
    type: Literal["text"]
    text: str

class ImageUrl(TypedDict):
    """A hosted image or data URL; image contents and provider limits are caller-owned."""
    url: str
    detail: NotRequired[Literal["auto", "low", "high"]]

class ImagePromptContent(TypedDict):
    type: Literal["image_url"]
    image_url: ImageUrl

PromptContent: TypeAlias = str | list[TextPromptContent | ImagePromptContent]

class PromptSection(TypedDict):
    """
    Represents a section of an LLM prompt with an associated role. By default the translator sends
    schema instructions as "system" and the request as "user". Repairs append the rejected response
    as "assistant" and the diagnostic as "user".
    """
    role: Literal["system", "user", "assistant"]
    content: PromptContent

def _normalize_prompt(prompt: object) -> Result[list[PromptSection]]:
    if isinstance(prompt, str):
        return Success([{"role": "user", "content": prompt}])
    if not isinstance(prompt, list):
        return Failure("Prompt must be a string or a list of prompt sections.")

    for section_index, section in enumerate(cast(list[object], prompt)):
        location = f"Prompt section {section_index}"
        if not isinstance(section, dict):
            return Failure(f"{location} must be a prompt-section dictionary.")
        fields = cast(dict[object, object], section)
        role = fields.get("role")
        if not isinstance(role, str) or role not in ("system", "user", "assistant"):
            return Failure(f"{location} must have a supported role.")
        content = fields.get("content")
        if isinstance(content, str):
            continue
        if not isinstance(content, list):
            return Failure(f"{location} content must be a string or a list of tagged parts.")

        for part_index, part in enumerate(cast(list[object], content)):
            part_location = f"{location}, part {part_index}"
            if not isinstance(part, dict):
                return Failure(f"{part_location} must be a tagged text or image_url dictionary.")
            part_fields = cast(dict[object, object], part)
            part_type = part_fields.get("type")
            if not isinstance(part_type, str):
                return Failure(f"{part_location} must have a supported type tag.")
            if part_type == "text":
                if not isinstance(part_fields.get("text"), str):
                    return Failure(f"{part_location} text must be a string.")
            elif part_type == "image_url":
                if role != "user":
                    return Failure(f"{part_location}: images are only supported in user messages.")
                image = part_fields.get("image_url")
                if not isinstance(image, dict):
                    return Failure(f"{part_location} image_url must be a dictionary.")
                image_fields = cast(dict[object, object], image)
                url = image_fields.get("url")
                if not isinstance(url, str) or not url:
                    return Failure(f"{part_location} image_url.url must be a nonempty string.")
                if "detail" in image_fields:
                    detail = image_fields["detail"]
                    if not isinstance(detail, str) or detail not in ("auto", "low", "high"):
                        return Failure(f"{part_location} image_url.detail must be auto, low, or high.")
            else:
                return Failure(f"{part_location} must have a supported type tag.")

    return Success(deepcopy(cast(list[PromptSection], prompt)))

class _ResponsesTextContent(TypedDict):
    type: Literal["input_text", "output_text"]
    text: str

class _ResponsesImageContent(TypedDict):
    type: Literal["input_image"]
    image_url: str
    detail: NotRequired[Literal["auto", "low", "high"]]

class _ResponsesPromptSection(TypedDict):
    role: Literal["system", "user", "assistant"]
    content: str | list[_ResponsesTextContent | _ResponsesImageContent]

def _responses_input(prompt: list[PromptSection]) -> list[_ResponsesPromptSection]:
    messages: list[_ResponsesPromptSection] = []
    for section in prompt:
        content = section["content"]
        if isinstance(content, str):
            messages.append({"role": section["role"], "content": content})
            continue
        parts: list[_ResponsesTextContent | _ResponsesImageContent] = []
        for part in content:
            if part["type"] == "text":
                parts.append({
                    "type": "output_text" if section["role"] == "assistant" else "input_text",
                    "text": part["text"],
                })
            else:
                image: _ResponsesImageContent = {"type": "input_image", "image_url": part["image_url"]["url"]}
                if "detail" in part["image_url"]:
                    image["detail"] = part["image_url"]["detail"]
                parts.append(image)
        messages.append({"role": section["role"], "content": parts})
    return messages

TokenProvider = Callable[[], str | Awaitable[str]]

class _DefaultTemperature(Enum):
    DEFAULT = 0

def _resolve_temperature(
    temperature: object, use_responses_api: bool,
) -> float | None:
    if isinstance(temperature, _DefaultTemperature):
        return None if use_responses_api else 0.0
    if temperature is not None and (
        isinstance(temperature, bool) or not isinstance(temperature, (int, float)) or not math.isfinite(temperature)
    ):
        raise ValueError("Temperature must be a finite number or None.")
    return temperature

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

class _ClientMessage(Protocol):
    @property
    def content(self) -> str | None: ...

class _ClientChoice(Protocol):
    @property
    def message(self) -> _ClientMessage: ...

class _ClientCompletion(Protocol):
    @property
    def choices(self) -> Sequence[_ClientChoice]: ...

class _ClientCompletions(Protocol):
    @property
    def create(self) -> Callable[..., Awaitable[_ClientCompletion]]:
        # SDK methods have overloaded parameters; require the awaited response shape.
        ...

class _ClientChat(Protocol):
    @property
    def completions(self) -> _ClientCompletions: ...

class ChatCompletionClient(Protocol):
    """An asynchronous OpenAI-compatible Chat Completions client supplied by the caller."""
    @property
    def chat(self) -> _ClientChat: ...

class _ClientResponses(Protocol):
    @property
    def create(self) -> Callable[..., Awaitable[object]]:
        # Validate canonical envelopes at runtime, whether mappings or SDK objects.
        ...

class ResponsesClient(Protocol):
    """An asynchronous OpenAI-compatible Responses client supplied by the caller."""
    @property
    def responses(self) -> _ClientResponses: ...

def _response_field(value: object, name: str) -> object:
    if isinstance(value, Mapping):
        return cast(Mapping[str, object], value).get(name)
    return getattr(value, name, None)

def _responses_completion_result(response: object) -> Result[str]:
    if _response_field(response, "status") not in (None, "completed"):
        return Failure("Responses API returned a response that was not completed.")
    if _response_field(response, "error") is not None or _response_field(response, "incomplete_details") is not None:
        return Failure("Responses API returned an error or incomplete response.")
    output = _response_field(response, "output")
    if not isinstance(output, list):
        return Failure("Responses API returned a missing or malformed output list.")

    text_parts: list[str] = []
    for item in cast(list[object], output):
        item_type = _response_field(item, "type")
        if _response_field(item, "status") not in (None, "completed"):
            return Failure("Responses API returned output that was not completed.")
        if item_type == "reasoning":
            continue
        if item_type != "message" or _response_field(item, "role") != "assistant":
            return Failure("Responses API returned unsupported output.")
        content = _response_field(item, "content")
        if not isinstance(content, list) or not content:
            return Failure("Responses API returned missing or malformed message content.")
        for part in cast(list[object], content):
            part_type = _response_field(part, "type")
            if part_type in ("refusal", "blocked"):
                return Failure("Responses API refused or blocked the request.")
            if part_type != "output_text":
                return Failure("Responses API returned unsupported message content.")
            text = _response_field(part, "text")
            if not isinstance(text, str):
                return Failure("Responses API returned missing or malformed text content.")
            text_parts.append(text)
    if not text_parts:
        return Failure("Responses API returned no text content.")
    return Success("".join(text_parts))

class _ClientLanguageModel(TypeChatLanguageModel):
    _client: ChatCompletionClient
    _model: str
    _temperature: float | None

    def __init__(self, client: ChatCompletionClient, model: str, temperature: float | None):
        super().__init__()
        self._client = client
        self._model = model
        self._temperature = temperature

    @override
    async def complete(self, prompt: str | list[PromptSection]) -> Result[str]:
        normalized = _normalize_prompt(prompt)
        if isinstance(normalized, Failure):
            return normalized
        temperature_options = {"temperature": self._temperature} if self._temperature is not None else {}
        completion = await self._client.chat.completions.create(
            model=self._model,
            messages=normalized.value,
            **temperature_options,
            n=1,
            stream=False,
        )
        if not completion.choices:
            return Failure("Client completion returned no choices.")
        if _chat_reply_filtered(completion, completion.choices[0]):
            return Failure("Client completion was filtered or refused.")
        content = completion.choices[0].message.content
        if not isinstance(content, str):
            return Failure("Client completion returned no text content.")
        return Success(content)

class _ResponsesClientLanguageModel(TypeChatLanguageModel):
    _client: ResponsesClient
    _model: str
    _temperature: float | None

    def __init__(self, client: ResponsesClient, model: str, temperature: float | None):
        super().__init__()
        self._client = client
        self._model = model
        self._temperature = temperature

    @override
    async def complete(self, prompt: str | list[PromptSection]) -> Result[str]:
        normalized = _normalize_prompt(prompt)
        if isinstance(normalized, Failure):
            return normalized
        temperature_options = {"temperature": self._temperature} if self._temperature is not None else {}
        response = await self._client.responses.create(
            model=self._model, input=_responses_input(normalized.value), stream=False,
            **temperature_options,
        )
        return _responses_completion_result(response)

def create_openai_language_model_from_client(
    client: ChatCompletionClient | ResponsesClient,
    model: str,
    *,
    use_responses_api: bool = False,
    temperature: float | None | _DefaultTemperature = _DefaultTemperature.DEFAULT,
) -> TypeChatLanguageModel:
    """
    Adapts an already configured asynchronous OpenAI-compatible client.

    TypeChat does not import an SDK, reconfigure or close the client, or add retries or timeouts.
    Exceptions raised by the client propagate unchanged. The caller supplies the model name,
    or the deployment name for Azure OpenAI. Set use_responses_api=True to call responses.create
    instead of chat.completions.create. Only the selected API member is required.
    Temperature defaults to 0.0 for Chat Completions and is omitted for Responses.
    Pass a finite number to send it with either API, or None to omit it.
    """
    if not model.strip():
        raise ValueError("The client model or deployment name must not be empty.")
    resolved_temperature = _resolve_temperature(temperature, use_responses_api)
    if use_responses_api:
        if not callable(_response_field(_response_field(client, "responses"), "create")):
            raise ValueError("The configured client must provide responses.create.")
        return _ResponsesClientLanguageModel(cast(ResponsesClient, client), model, resolved_temperature)
    if not callable(_response_field(_response_field(_response_field(client, "chat"), "completions"), "create")):
        raise ValueError("The configured client must provide chat.completions.create.")
    return _ClientLanguageModel(cast(ChatCompletionClient, client), model, resolved_temperature)

_TRANSIENT_ERROR_CODES = [
    429,
    500,
    502,
    503,
    504,
]

class _ResponseTooLargeError(Exception):
    """Raised when a model response body exceeds the configured maximum size."""
    def __init__(self, max_bytes: int):
        super().__init__(f"REST API response exceeded the maximum allowed size of {max_bytes} bytes")

def _filter_results_blocked(results: object) -> bool:
    """Whether provider filter results mark any category, or any rule in a list of rules, as filtered."""
    if not isinstance(results, Mapping):
        return False
    for rule in cast(Mapping[str, object], results).values():
        rules = cast(list[object], rule) if isinstance(rule, list) else [rule]
        if any(_response_field(item, "filtered") is True for item in rules):
            return True
    return False

def _chat_reply_filtered(response: object, choice: object) -> bool:
    """Whether a Chat Completions reply reports content filtering or a refusal, as the TypeScript adapter checks."""
    if _response_field(choice, "finish_reason") == "content_filter":
        return True
    refusal = _response_field(_response_field(choice, "message"), "refusal")
    if isinstance(refusal, str) and refusal:
        return True
    if _filter_results_blocked(_response_field(choice, "content_filter_results")):
        return True
    prompt_results = _response_field(response, "prompt_filter_results")
    return isinstance(prompt_results, list) and any(
        _filter_results_blocked(_response_field(item, "content_filter_results")) for item in cast(list[object], prompt_results)
    )

def _chat_completion_result(raw: bytes) -> Result[str]:
    # A malformed success response is not transient, so it is reported instead of retried.
    try:
        response_body: object = json.loads(raw)
    except (ValueError, RecursionError):
        # Deeply nested input can exhaust the decoder's recursion limit instead of raising ValueError.
        return Failure("REST API returned malformed JSON.")
    choices = _response_field(response_body, "choices")
    if not isinstance(choices, list) or not choices:
        return Failure("REST API completion returned no choices.")
    if _chat_reply_filtered(response_body, cast(list[object], choices)[0]):
        return Failure("REST API completion was filtered or refused.")
    message = _response_field(cast(list[object], choices)[0], "message")
    if not isinstance(message, dict) or "content" not in message:
        return Failure("REST API completion returned a missing or malformed message.")
    content = cast(dict[str, object], message)["content"]
    if not isinstance(content, str):
        return Failure("REST API completion returned non-text content.")
    return Success(content)

_WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_IMF_FIXDATE = re.compile(r"(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT", re.ASCII)
_RFC_850_DATE = re.compile(r"(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT", re.ASCII)
_ASCTIME_DATE = re.compile(r"(\w{3}) (\w{3}) (\d{2}| \d) (\d{2}):(\d{2}):(\d{2}) (\d{4})", re.ASCII)

# Positive leap seconds: https://www.nist.gov/pml/time-and-frequency-division/time-realization/leap-seconds
_LEAP_SECOND_YEARS: dict[tuple[int, int], set[int]] = {
    (6, 30): {1972, 1981, 1982, 1983, 1985, 1992, 1993, 1994, 1997, 2012, 2015},
    (12, 31): {1972, 1973, 1974, 1975, 1976, 1977, 1978, 1979, 1987, 1989, 1990, 1995, 1998, 2005, 2008, 2016},
}


def _parse_http_date(value: str) -> datetime | None:
    """
    Parses an HTTP-date in one of the three formats RFC 9110 section 5.6.7 allows (IMF-fixdate,
    RFC 850 and asctime), all in GMT. Returns None for anything else.
    """
    two_digit_year = False
    if match := _IMF_FIXDATE.fullmatch(value):
        weekday, day, month, year, hour, minute, second = match.groups()
    elif match := _RFC_850_DATE.fullmatch(value):
        weekday, day, month, year, hour, minute, second = match.groups()
        two_digit_year = True
    elif match := _ASCTIME_DATE.fullmatch(value):
        weekday, month, day, hour, minute, second, year = match.groups()
    else:
        return None
    if month not in _MONTHS:
        return None
    month, day, year = _MONTHS.index(month) + 1, int(day), int(year)
    hour, minute, second = int(hour), int(minute), int(second)
    years = (year,)
    if two_digit_year:
        now = datetime.fromtimestamp(time.time(), timezone.utc)
        # Pick the latest matching year at most 50 years ahead. Compare UTC fields
        # directly so a February 29 cutoff never rolls over into March.
        cutoff = now.year + 50
        year = cutoff - (cutoff - year) % 100
        now_fields = (now.month, now.day, now.hour, now.minute, now.second)
        if year == cutoff and (month, day, hour, minute, second) > now_fields:
            year -= 100
        # At +/-50 years, the weekday or a leap day can identify the other century.
        years = (year, year - 100) if year == cutoff else (year,)

    leap_second = second == 60
    for candidate in years:
        if candidate < 1900:
            continue
        if leap_second and (
            (hour, minute) != (23, 59) or candidate not in _LEAP_SECOND_YEARS.get((month, day), ())
        ):
            continue
        try:
            parsed = datetime(candidate, month, day, hour, minute, 59 if leap_second else second, tzinfo=timezone.utc)
        except ValueError:
            continue
        expected = _WEEKDAYS[parsed.weekday()]
        if weekday == (expected if two_digit_year else expected[:3]):
            return parsed + timedelta(seconds=1) if leap_second else parsed
    return None


def _retry_delay_seconds(response: httpx.Response, default: float, maximum: float) -> float:
    """
    A transient response's `Retry-After` (whole seconds or an HTTP-date) overrides the default
    pause, capped at `maximum` for each retry. Dates at or before the current time mean no wait.
    Missing or invalid headers use `default`.
    """
    retry_after: str = response.headers.get("retry-after", "").strip(" \t")
    if re.fullmatch(r"[0-9]+", retry_after):
        return min(float(retry_after), maximum)
    retry_at = _parse_http_date(retry_after)
    if retry_at is None:
        return default
    return min(max(retry_at.timestamp() - time.time(), 0.0), maximum)

class HttpxLanguageModel(TypeChatLanguageModel, AsyncContextManager):
    url: str
    headers: dict[str, str]
    default_params: dict[str, str]
    temperature: float | None
    # Specifies the maximum number of retry attempts.
    max_retry_attempts: int = 3
    # Default retry pause in seconds. A valid Retry-After overrides the pause, capped
    # at retry_pause_seconds * max_retry_attempts for each retry.
    retry_pause_seconds: float = 1.0
    # Specifies how long a request should wait in seconds
    # before timing out with a Failure.
    timeout_seconds = 10
    # Specifies the maximum size, in bytes, of a response body that will be read from the
    # model endpoint (the default is 100 MB). A larger response is rejected without being fully
    # buffered in memory, preventing a malicious or malfunctioning endpoint from exhausting memory.
    # Set to 0 or a negative value to disable the limit.
    max_response_bytes: int = 100 * 1024 * 1024
    _async_client: httpx.AsyncClient
    _token_provider: TokenProvider | None
    _use_responses_api: bool

    def __init__(
        self,
        url: str,
        headers: dict[str, str],
        default_params: dict[str, str],
        *,
        token_provider: TokenProvider | None = None,
        use_responses_api: bool = False,
        temperature: float | None | _DefaultTemperature = _DefaultTemperature.DEFAULT,
    ):
        super().__init__()
        if use_responses_api:
            try:
                endpoint = httpx.URL(url)
            except httpx.InvalidURL:
                raise ValueError("Responses API requires a complete HTTP or HTTPS endpoint.") from None
            if not endpoint.is_absolute_url or endpoint.scheme not in ("http", "https"):
                raise ValueError("Responses API requires a complete HTTP or HTTPS endpoint.")
            model = default_params.get("model")
            if model is None or not model.strip():
                raise ValueError("Responses API requires a nonempty model or deployment name.")
        self.url = url
        self.headers = headers
        self.default_params = default_params
        self._token_provider = token_provider
        self._use_responses_api = use_responses_api
        self.temperature = _resolve_temperature(temperature, use_responses_api)
        self._async_client = httpx.AsyncClient()

    @override
    async def complete(self, prompt: str | list[PromptSection]) -> Success[str] | Failure:
        normalized = _normalize_prompt(prompt)
        if isinstance(normalized, Failure):
            return normalized
        headers = {
            "Content-Type": "application/json",
            **self.headers,
        }

        body: dict[str, object]
        if self._use_responses_api:
            body = {"model": self.default_params["model"], "input": _responses_input(normalized.value), "stream": False}
        else:
            body = {
                **self.default_params,
                "messages": normalized.value,
                "n": 1,
            }
        body["temperature"] = self.temperature
        if self.temperature is None:
            del body["temperature"]
        retry_count = 0
        while True:
            try:
                request_headers = headers
                if self._token_provider is not None:
                    token = self._token_provider()
                    if isawaitable(token):
                        token = await token
                    if not isinstance(token, str) or re.fullmatch(r"[\x21-\x7e]+", token) is None:
                        return Failure("Token provider must return a nonempty, header-safe bearer-token string.")
                    request_headers = {**headers, "Authorization": f"Bearer {token}"}
                async with self._async_client.stream(
                    "POST",
                    self.url,
                    headers=request_headers,
                    json=body,
                    timeout=self.timeout_seconds,
                ) as response:
                    if response.is_success:
                        raw = await self._read_capped(response)
                        if self._use_responses_api:
                            try:
                                response_body: object = json.loads(raw)
                            except (ValueError, RecursionError):
                                # Deeply nested input can raise RecursionError instead of ValueError.
                                return Failure("Responses API returned malformed JSON.")
                            return _responses_completion_result(response_body)
                        return _chat_completion_result(raw)

                    if response.status_code not in _TRANSIENT_ERROR_CODES or retry_count >= self.max_retry_attempts:
                        if self._use_responses_api:
                            return Failure(f"Responses API request failed with HTTP status {response.status_code}.")
                        return Failure(f"REST API error {response.status_code}: {response.reason_phrase}")
                    retry_delay = _retry_delay_seconds(
                        response, self.retry_pause_seconds, self.retry_pause_seconds * self.max_retry_attempts
                    )
            except _ResponseTooLargeError as e:
                return Failure(str(e))
            except Exception as e:
                if retry_count >= self.max_retry_attempts:
                    if self._use_responses_api:
                        return Failure("Responses API request failed.")
                    return Failure(str(e) or f"{repr(e)} raised from within internal TypeChat language model.")
                retry_delay = self.retry_pause_seconds

            await asyncio.sleep(retry_delay)
            retry_count += 1

    async def _read_capped(self, response: httpx.Response) -> bytes:
        """
        Reads a response body while enforcing `max_response_bytes`. The body is read incrementally
        and the read is aborted as soon as the accumulated size exceeds the limit, so an oversized
        response is never fully buffered in memory. A non-positive limit disables the check.
        """
        max_bytes = self.max_response_bytes
        if max_bytes <= 0:
            return await response.aread()

        # Fail fast when the server advertises an oversized body up front.
        content_length = response.headers.get("content-length")
        if content_length is not None:
            try:
                advertised = int(content_length)
            except ValueError:
                advertised = None
            if advertised is not None and advertised > max_bytes:
                raise _ResponseTooLargeError(max_bytes)

        buffer = bytearray()
        async for chunk in response.aiter_bytes():
            buffer.extend(chunk)
            if len(buffer) > max_bytes:
                raise _ResponseTooLargeError(max_bytes)
        return bytes(buffer)

    @override
    async def __aenter__(self) -> Self:
        return self

    @override
    async def __aexit__(self, __exc_type: type[BaseException] | None, __exc_value: BaseException | None, __traceback: TracebackType | None) -> bool | None:
        await self._async_client.aclose()

    def __del__(self):
        try:
            asyncio.get_running_loop().create_task(self._async_client.aclose())
        except Exception:
            pass

def create_language_model(
    vals: dict[str, str | None],
    *,
    use_responses_api: bool = False,
    model: str | None = None,
    temperature: float | None | _DefaultTemperature = _DefaultTemperature.DEFAULT,
) -> HttpxLanguageModel:
    """
    Creates a language model encapsulation of an OpenAI or Azure OpenAI REST API endpoint
    chosen by a dictionary of variables (typically just `os.environ`).

    If `OPENAI_API_KEY` is set to a nonempty value, an OpenAI model is constructed.
    OPENAI_MODEL is required unless model is supplied explicitly. OPENAI_ENDPOINT defaults to
    the Chat Completions endpoint, but must be supplied in Responses mode.

    Otherwise, if `AZURE_OPENAI_API_KEY` is set to a nonempty value, an Azure OpenAI model is constructed.
    AZURE_OPENAI_ENDPOINT is required. Responses mode also requires an explicit model/deployment name.

    If neither key variable is set, an exception is thrown. A blank or whitespace-only value, such as
    `NAME=` in a `.env` file, is treated as unset for every variable. Other values are used as given.
    @returns An instance of `TypeChatLanguageModel`.

    Args:
        vals: A dictionary of variables. Typically just `os.environ`.
        use_responses_api: Use Responses instead of Chat Completions. Requires a complete endpoint.
        model: An optional explicit model or Azure deployment name. Required for Azure Responses;
            otherwise OpenAI uses OPENAI_MODEL and legacy Azure requests omit the model.
        temperature: Sampling temperature. Defaults to 0.0 for Chat Completions and omission for Responses.
            A finite number is sent with either API; None omits the parameter.
    """
    
    def optional_var(name: str) -> str | None:
        val = vals.get(name, None)
        # Spaces or tabs alone are as unset as an empty or missing value.
        return None if not val or val.isspace() else val

    def required_var(name: str) -> str:
        val = optional_var(name)
        if val is None:
            raise ValueError(f"Missing environment variable {name}.")
        return val

    if optional_var("OPENAI_API_KEY") is not None:
        api_key = required_var("OPENAI_API_KEY")
        model_name = model if model is not None else required_var("OPENAI_MODEL")
        endpoint = optional_var("OPENAI_ENDPOINT")
        org = optional_var("OPENAI_ORGANIZATION") or optional_var("OPENAI_ORG") or ""
        return create_openai_language_model(
            api_key, model_name, endpoint, org, use_responses_api=use_responses_api, temperature=temperature,
        )

    elif optional_var("AZURE_OPENAI_API_KEY") is not None:
        api_key=required_var("AZURE_OPENAI_API_KEY")
        endpoint=required_var("AZURE_OPENAI_ENDPOINT")
        return create_azure_openai_language_model(
            api_key, endpoint, model=model, use_responses_api=use_responses_api, temperature=temperature,
        )
    else:
        raise ValueError("Missing environment variables for OPENAI_API_KEY or AZURE_OPENAI_API_KEY.")

def create_openai_language_model(
    api_key: str,
    model: str,
    endpoint: str | None = None,
    org: str = "",
    *,
    use_responses_api: bool = False,
    temperature: float | None | _DefaultTemperature = _DefaultTemperature.DEFAULT,
) -> HttpxLanguageModel:
    """
    Creates a language model encapsulation of an OpenAI REST API endpoint.

    Args:
        api_key: The OpenAI API key.
        model: The OpenAI model name.
        endpoint: The complete OpenAI REST API endpoint. Required in Responses mode;
            otherwise defaults to https://api.openai.com/v1/chat/completions.
        org: The OpenAI organization.
        use_responses_api: Use Responses instead of Chat Completions, without endpoint inference or fallback.
        temperature: Sampling temperature. Defaults to 0.0 for Chat Completions and omission for Responses.
            A finite number is sent with either API; None omits the parameter.
    """
    if endpoint is None:
        if use_responses_api:
            raise ValueError("Responses API requires an explicit endpoint.")
        endpoint = "https://api.openai.com/v1/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "OpenAI-Organization": org,
    }
    default_params = {
        "model": model,
    }
    return HttpxLanguageModel(
        url=endpoint, headers=headers, default_params=default_params, use_responses_api=use_responses_api,
        temperature=temperature,
    )

def create_azure_openai_language_model(
    api_key: str | None,
    endpoint: str,
    *,
    token_provider: TokenProvider | None = None,
    use_responses_api: bool = False,
    model: str | None = None,
    temperature: float | None | _DefaultTemperature = _DefaultTemperature.DEFAULT,
) -> HttpxLanguageModel:
    """
    Creates a language model encapsulation of an Azure OpenAI REST API endpoint.

    Args:
        api_key: The Azure OpenAI API key, or None when using a token provider.
        endpoint: The Azure OpenAI REST API endpoint.
        token_provider: An optional synchronous or asynchronous bearer-token provider.
            Invoked for each request attempt; the provider is responsible for caching and renewal.
        use_responses_api: Use Responses instead of Chat Completions, without endpoint inference or fallback.
        model: The model or deployment name. Required in Responses mode; omitted from legacy Azure bodies.
        temperature: Sampling temperature. Defaults to 0.0 for Chat Completions and omission for Responses.
            A finite number is sent with either API; None omits the parameter.
    """
    default_params = {"model": model} if model is not None else {}
    if token_provider is not None:
        if api_key is not None:
            raise ValueError("Specify either an API key or a token provider, not both.")
        return HttpxLanguageModel(
            url=endpoint, headers={}, default_params=default_params,
            token_provider=token_provider, use_responses_api=use_responses_api, temperature=temperature,
        )
    if api_key is None:
        raise ValueError("Specify an API key or a token provider.")
    headers = {
        # Needed when using managed identity
        "Authorization": f"Bearer {api_key}",
        # Needed when using regular API key
        "api-key": api_key,
    }
    return HttpxLanguageModel(
        url=endpoint, headers=headers, default_params=default_params, use_responses_api=use_responses_api,
        temperature=temperature,
    )
