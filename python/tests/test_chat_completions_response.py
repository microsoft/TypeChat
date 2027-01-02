"""
Tests for how HttpxLanguageModel reads successful Chat Completions responses.

A malformed success response is not transient, so it is reported once instead of being sent again.
A filtered or refused reply is reported as a failure too, so it is not sent for repair.
These use httpx.MockTransport, so no request reaches a real endpoint.
"""

import asyncio
import json
from collections.abc import Callable
from types import SimpleNamespace
from typing_extensions import TypedDict, cast

import httpx
import pytest
import typechat
from typechat._internal.model import HttpxLanguageModel


Handler = Callable[[httpx.Request], httpx.Response]
MockClient = Callable[[Handler], httpx.AsyncClient]


@pytest.fixture
def mock_client(monkeypatch: pytest.MonkeyPatch) -> MockClient:
    async_client = httpx.AsyncClient

    def create(handler: Handler) -> httpx.AsyncClient:
        client = async_client(transport=httpx.MockTransport(handler))
        monkeypatch.setattr(httpx, "AsyncClient", lambda: client)
        return client

    return create


def _model() -> HttpxLanguageModel:
    model = typechat.create_openai_language_model("key", "model", "https://example.invalid/v1/chat/completions")
    # Keep the default retry allowance, so a retried response would send several requests.
    model.retry_pause_seconds = 0
    return model


def _serve(mock_client: MockClient, *responses: httpx.Response) -> list[httpx.Request]:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return responses[min(len(requests), len(responses)) - 1]

    mock_client(handler)
    return requests


def _completion(content: object) -> object:
    return {"choices": [{"message": {"role": "assistant", "content": content}}]}


@pytest.mark.parametrize(
    "raw",
    [b"not JSON: private-marker", b"\xff", b'{"choices":', b'{"choices":' + b"[" * 32768],
    ids=["text", "invalid-utf8", "truncated", "deeply-nested"],
)
def test_invalid_json_is_a_failure_without_a_retry(raw: bytes, mock_client: MockClient):
    requests = _serve(mock_client, httpx.Response(200, content=raw))
    result = asyncio.run(_model().complete("hi"))
    assert result == typechat.Failure("REST API returned malformed JSON.")
    assert len(requests) == 1


@pytest.mark.parametrize(
    "body",
    [
        {"choices": []},
        {"choices": None},
        {"choices": {"message": {"content": "{}"}}},
        {"error": {"message": "private-marker"}},
        [],
        "text",
        None,
    ],
)
def test_missing_choices_are_a_failure_without_a_retry(body: object, mock_client: MockClient):
    requests = _serve(mock_client, httpx.Response(200, content=json.dumps(body).encode()))
    result = asyncio.run(_model().complete("hi"))
    assert result == typechat.Failure("REST API completion returned no choices.")
    assert len(requests) == 1


@pytest.mark.parametrize(
    "choice",
    [
        None,
        {},
        {"message": None},
        {"message": "text"},
        {"message": {"role": "assistant"}},
    ],
)
def test_malformed_message_is_a_failure_without_a_retry(choice: object, mock_client: MockClient):
    requests = _serve(mock_client, httpx.Response(200, json={"choices": [choice]}))
    result = asyncio.run(_model().complete("hi"))
    assert result == typechat.Failure("REST API completion returned a missing or malformed message.")
    assert len(requests) == 1


def test_text_including_empty_strings_is_distinct_from_non_text_content(mock_client: MockClient):
    _serve(mock_client, httpx.Response(200, json=_completion('{"name": "Ada"}')))
    assert asyncio.run(_model().complete("hi")) == typechat.Success('{"name": "Ada"}')

    _serve(mock_client, httpx.Response(200, json=_completion("")))
    assert asyncio.run(_model().complete("hi")) == typechat.Success("")

    _serve(mock_client, httpx.Response(200, json=_completion([{"type": "text", "text": "{}"}])))
    assert asyncio.run(_model().complete("hi")) == typechat.Failure("REST API completion returned non-text content.")


def test_transient_status_is_still_retried(mock_client: MockClient):
    requests = _serve(
        mock_client,
        httpx.Response(503),
        httpx.Response(200, json=_completion('{"name": "Ada"}')),
    )
    assert asyncio.run(_model().complete("hi")) == typechat.Success('{"name": "Ada"}')
    assert len(requests) == 2


class _Person(TypedDict):
    name: str


@pytest.mark.parametrize(
    "body, message",
    [
        ({"choices": []}, "REST API completion returned no choices."),
        (_completion(None), "REST API completion returned non-text content."),
    ],
)
def test_translator_sends_one_request_for_a_malformed_response(body: object, message: str, mock_client: MockClient):
    requests = _serve(mock_client, httpx.Response(200, json=body))
    translator = typechat.TypeChatJsonTranslator(_model(), typechat.TypeChatValidator(_Person), _Person)
    result = asyncio.run(translator.translate("Ada"))
    assert result == typechat.Failure(message)
    assert len(requests) == 1
    assert json.loads(requests[0].content)["messages"][-1] == {"role": "user", "content": "Ada"}


# Filtered or refused replies are failures, as in the TypeScript adapter, even when they carry text.
_FILTERED = {"hate": {"filtered": True, "severity": "high"}}
_NOT_FILTERED = {"hate": {"filtered": False, "severity": "safe"}}


def _choice(content: object = '{"name": "Ada"}', **fields: object) -> dict[str, object]:
    message: dict[str, object] = {"role": "assistant", "content": content}
    if "refusal" in fields:
        message["refusal"] = fields.pop("refusal")
    return {"index": 0, "message": message, "finish_reason": "stop", **fields}


_FILTERED_BODIES = {
    "content-filter-finish": {"choices": [_choice(finish_reason="content_filter")]},
    "refusal-with-text": {"choices": [_choice(refusal="I cannot help with that.")]},
    "refusal-without-text": {"choices": [_choice(content=None, refusal="I cannot help with that.")]},
    "choice-filter-results": {"choices": [_choice(content_filter_results=_FILTERED)]},
    "choice-filter-rule-list": {"choices": [_choice(content_filter_results={"custom_blocklists": [{"id": "list", "filtered": True}]})]},
    "prompt-filter-results": {
        "choices": [_choice()],
        "prompt_filter_results": [{"prompt_index": 0, "content_filter_results": _FILTERED}],
    },
}


@pytest.mark.parametrize("body", list(_FILTERED_BODIES.values()), ids=list(_FILTERED_BODIES))
def test_filtered_or_refused_replies_are_failures(body: object, mock_client: MockClient):
    requests = _serve(mock_client, httpx.Response(200, json=body))
    result = asyncio.run(_model().complete("hi"))
    assert result == typechat.Failure("REST API completion was filtered or refused.")
    assert len(requests) == 1


def test_translator_sends_no_repair_request_for_a_filtered_reply(mock_client: MockClient):
    requests = _serve(
        mock_client,
        httpx.Response(200, json=_FILTERED_BODIES["content-filter-finish"]),
        httpx.Response(200, json=_completion('{"name": "Ada"}')),
    )
    translator = typechat.TypeChatJsonTranslator(_model(), typechat.TypeChatValidator(_Person), _Person)
    result = asyncio.run(translator.translate("Ada"))
    assert result == typechat.Failure("REST API completion was filtered or refused.")
    assert len(requests) == 1


_UNFILTERED_BODIES = {
    "stop": {"choices": [_choice()]},
    "empty-refusal": {"choices": [_choice(refusal="")]},
    "null-refusal": {"choices": [_choice(refusal=None)]},
    "unfiltered-results": {
        "choices": [_choice(content_filter_results=_NOT_FILTERED)],
        "prompt_filter_results": [{"prompt_index": 0, "content_filter_results": _NOT_FILTERED}],
    },
}


@pytest.mark.parametrize("body", list(_UNFILTERED_BODIES.values()), ids=list(_UNFILTERED_BODIES))
def test_unfiltered_replies_keep_their_text(body: object, mock_client: MockClient):
    _serve(mock_client, httpx.Response(200, json=body))
    assert asyncio.run(_model().complete("hi")) == typechat.Success('{"name": "Ada"}')


class _Completions:
    def __init__(self, reply: object):
        super().__init__()
        self.reply = reply
        self.calls = 0

    async def create(self, **kwargs: object) -> object:
        self.calls += 1
        return self.reply


def _client_reply(choice: dict[str, object], **fields: object) -> SimpleNamespace:
    message = cast(dict[str, object], choice["message"])
    return SimpleNamespace(
        choices=[SimpleNamespace(
            message=SimpleNamespace(content=message["content"], refusal=message.get("refusal")),
            finish_reason=choice["finish_reason"],
            content_filter_results=choice.get("content_filter_results"),
        )],
        **fields,
    )


def _client(completions: _Completions) -> typechat.ChatCompletionClient:
    return cast(typechat.ChatCompletionClient, SimpleNamespace(chat=SimpleNamespace(completions=completions)))


@pytest.mark.parametrize(
    "reply",
    [
        _client_reply(_choice(finish_reason="content_filter")),
        _client_reply(_choice(refusal="I cannot help with that.")),
        _client_reply(_choice(content_filter_results=_FILTERED)),
        _client_reply(_choice(), prompt_filter_results=[{"prompt_index": 0, "content_filter_results": _FILTERED}]),
    ],
    ids=["content-filter-finish", "refusal", "choice-filter-results", "prompt-filter-results"],
)
def test_configured_client_filtered_or_refused_replies_are_failures(reply: object):
    completions = _Completions(reply)
    model = typechat.create_openai_language_model_from_client(_client(completions), "gpt-test")
    translator = typechat.TypeChatJsonTranslator(model, typechat.TypeChatValidator(_Person), _Person)
    assert asyncio.run(translator.translate("Ada")) == typechat.Failure("Client completion was filtered or refused.")
    assert completions.calls == 1


def test_configured_client_unfiltered_reply_keeps_its_text():
    completions = _Completions(_client_reply(_choice(content_filter_results=_NOT_FILTERED)))
    model = typechat.create_openai_language_model_from_client(_client(completions), "gpt-test")
    assert asyncio.run(model.complete("hi")) == typechat.Success('{"name": "Ada"}')
