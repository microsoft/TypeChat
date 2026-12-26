"""
Tests for HttpxLanguageModel response-size limiting (DoS hardening).

These use httpx.MockTransport to drive HttpxLanguageModel.complete without a real endpoint.
"""

import asyncio
from collections.abc import Callable

import httpx
import pytest
import typechat
from typechat._internal.model import HttpxLanguageModel


class _MockHttpxLanguageModel(HttpxLanguageModel):
    def use_mock_transport(self, handler: Callable[[httpx.Request], httpx.Response]) -> None:
        self._async_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _make_model(handler: Callable[[httpx.Request], httpx.Response]) -> HttpxLanguageModel:
    model = _MockHttpxLanguageModel(
        url="https://example.invalid/v1/chat/completions",
        headers={},
        default_params={"model": "gpt-test"},
    )
    # Route the model's requests through a mock transport instead of the network.
    model.use_mock_transport(handler)
    return model


def _completion_payload(content: str) -> dict[str, list[dict[str, dict[str, str]]]]:
    return {"choices": [{"message": {"role": "assistant", "content": content}}]}


def test_reads_response_within_size_limit():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_completion_payload("Hello!"))

    model = _make_model(handler)
    result = asyncio.run(model.complete("hi"))
    assert isinstance(result, typechat.Success)
    assert result.value == "Hello!"


def test_rejects_oversized_response_via_content_length():
    def handler(request: httpx.Request) -> httpx.Response:
        # httpx sets Content-Length for an eager JSON body, exercising the fast-fail path.
        return httpx.Response(200, json=_completion_payload("x" * 5000))

    model = _make_model(handler)
    model.max_response_bytes = 100
    result = asyncio.run(model.complete("hi"))
    assert isinstance(result, typechat.Failure)
    assert "maximum allowed size" in result.message


def test_rejects_oversized_streamed_response_without_content_length():
    async def body():
        # A chunked body (no Content-Length) forces the incremental accumulation check.
        for _ in range(16):
            yield b"x" * 256

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body())

    model = _make_model(handler)
    model.max_response_bytes = 512
    result = asyncio.run(model.complete("hi"))
    assert isinstance(result, typechat.Failure)
    assert "maximum allowed size" in result.message


def test_size_limit_disabled_allows_large_response():
    big_content = "x" * 5000

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_completion_payload(big_content))

    model = _make_model(handler)
    model.max_response_bytes = 0
    result = asyncio.run(model.complete("hi"))
    assert isinstance(result, typechat.Success)
    assert result.value == big_content


def _retry_then_succeed(retry_after: str | None) -> Callable[[httpx.Request], httpx.Response]:
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            headers = {} if retry_after is None else {"Retry-After": retry_after}
            return httpx.Response(429, headers=headers)
        return httpx.Response(200, json=_completion_payload("Hello!"))

    return handler


def _complete_recording_sleeps(monkeypatch: pytest.MonkeyPatch, retry_after: str | None) -> list[float]:
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)

    monkeypatch.setattr("typechat._internal.model.asyncio.sleep", fake_sleep)
    model = _make_model(_retry_then_succeed(retry_after))
    result = asyncio.run(model.complete("hi"))
    assert isinstance(result, typechat.Success)
    return sleeps


def test_waits_for_retry_after_seconds_on_transient_error(monkeypatch: pytest.MonkeyPatch):
    assert _complete_recording_sleeps(monkeypatch, "2") == [2.0]


def test_caps_retry_after_at_total_retry_budget(monkeypatch: pytest.MonkeyPatch):
    # Same cap as TypeScript: retry pause times the number of retry attempts.
    assert _complete_recording_sleeps(monkeypatch, "120") == [3.0]


@pytest.mark.parametrize("retry_after", [None, "-1", "soon", ""])
def test_uses_retry_pause_without_a_usable_retry_after(monkeypatch: pytest.MonkeyPatch, retry_after: str | None):
    assert _complete_recording_sleeps(monkeypatch, retry_after) == [1.0]
