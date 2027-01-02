"""
Tests for how HttpxLanguageModel reads successful Chat Completions responses.

A malformed success response is not transient, so it is reported once instead of being sent again.
These use httpx.MockTransport, so no request reaches a real endpoint.
"""

import asyncio
import json
from collections.abc import Callable
from typing_extensions import TypedDict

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
