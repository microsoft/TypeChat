"""
Tests for HttpxLanguageModel response-size limiting (DoS hardening).

These use httpx.MockTransport to drive HttpxLanguageModel.complete without a real endpoint.
"""

import asyncio
import time
from collections.abc import Callable

import httpx
import pytest
import typechat
from typechat._internal.model import HttpxLanguageModel


class _MockHttpxLanguageModel(HttpxLanguageModel):
    def use_mock_transport(self, handler: Callable[[httpx.Request], httpx.Response]) -> None:
        self._async_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _make_model(
    handler: Callable[[httpx.Request], httpx.Response], *, use_responses_api: bool = False
) -> HttpxLanguageModel:
    model = _MockHttpxLanguageModel(
        url="https://example.invalid/v1/responses" if use_responses_api else "https://example.invalid/v1/chat/completions",
        headers={},
        default_params={"model": "gpt-test"},
        use_responses_api=use_responses_api,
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


_RESPONSES_PAYLOAD = {
    "status": "completed",
    "output": [
        {
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": "Hello!"}],
        }
    ],
}

# Frozen clock for HTTP-date Retry-After values: Sun, 06 Nov 1994 08:49:37 GMT.
_NOW = 784111777.0


@pytest.fixture(params=[False, True], ids=["chat_completions", "responses"])
def use_responses_api(request: pytest.FixtureRequest) -> bool:
    return request.param


def _retry_then_succeed(retry_after: str | None, use_responses_api: bool) -> Callable[[httpx.Request], httpx.Response]:
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            headers = {} if retry_after is None else {"Retry-After": retry_after}
            return httpx.Response(429, headers=headers)
        return httpx.Response(200, json=_RESPONSES_PAYLOAD if use_responses_api else _completion_payload("Hello!"))

    return handler


def _complete_recording_sleeps(
    monkeypatch: pytest.MonkeyPatch, retry_after: str | None, use_responses_api: bool
) -> list[float]:
    sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)

    monkeypatch.setattr("typechat._internal.model.asyncio.sleep", fake_sleep)
    monkeypatch.setattr(time, "time", lambda: _NOW)
    model = _make_model(_retry_then_succeed(retry_after, use_responses_api), use_responses_api=use_responses_api)
    result = asyncio.run(model.complete("hi"))
    assert isinstance(result, typechat.Success)
    assert result.value == "Hello!"
    return sleeps


def test_waits_for_retry_after_seconds_on_transient_error(monkeypatch: pytest.MonkeyPatch, use_responses_api: bool):
    assert _complete_recording_sleeps(monkeypatch, "2", use_responses_api) == [2.0]


def test_caps_retry_after_at_total_retry_budget(monkeypatch: pytest.MonkeyPatch, use_responses_api: bool):
    # Same cap as TypeScript: retry pause times the number of retry attempts.
    assert _complete_recording_sleeps(monkeypatch, "120", use_responses_api) == [3.0]


@pytest.mark.parametrize("retry_after", [None, "-1", "soon", ""])
def test_uses_retry_pause_without_a_usable_retry_after(
    monkeypatch: pytest.MonkeyPatch, use_responses_api: bool, retry_after: str | None
):
    assert _complete_recording_sleeps(monkeypatch, retry_after, use_responses_api) == [1.0]


@pytest.mark.parametrize(
    "retry_after",
    [
        "Sun, 06 Nov 1994 08:49:39 GMT",  # IMF-fixdate
        "Sunday, 06-Nov-94 08:49:39 GMT",  # RFC 850
        "Sun Nov  6 08:49:39 1994",  # asctime
    ],
)
def test_waits_until_a_retry_after_date(
    monkeypatch: pytest.MonkeyPatch, use_responses_api: bool, retry_after: str
):
    assert _complete_recording_sleeps(monkeypatch, retry_after, use_responses_api) == [2.0]


@pytest.mark.parametrize(
    "retry_after",
    [
        "Sun, 06 Nov 1994 08:51:37 GMT",
        # RFC 850 dates up to 50 years ahead stay in the future. The century is chosen by
        # comparing whole dates: 1944-11-06 08:49:36 is just over 50 years back, so it means 2044.
        "Monday, 05-Nov-40 08:49:37 GMT",
        "Sunday, 06-Nov-44 08:49:36 GMT",
        # The century is chosen before the calendar check: 29-Feb-00 is 2000, not 1900.
        "Tuesday, 29-Feb-00 08:49:39 GMT",
    ],
)
def test_caps_a_retry_after_date_at_total_retry_budget(
    monkeypatch: pytest.MonkeyPatch, use_responses_api: bool, retry_after: str
):
    assert _complete_recording_sleeps(monkeypatch, retry_after, use_responses_api) == [3.0]


@pytest.mark.parametrize(
    "retry_after",
    [
        "Sun, 06 Nov 1994 08:49:37 GMT",
        "Sun, 06 Nov 1994 08:40:00 GMT",
        # RFC 850 two-digit year: 2068 is more than 50 years ahead of 1994, so it means 1968.
        "Wednesday, 06-Nov-68 08:49:37 GMT",
        # Second 60 is a leap second.
        "Thu, 30 Jun 1994 23:59:60 GMT",
    ],
)
def test_retries_immediately_when_the_retry_after_date_has_passed(
    monkeypatch: pytest.MonkeyPatch, use_responses_api: bool, retry_after: str
):
    assert _complete_recording_sleeps(monkeypatch, retry_after, use_responses_api) == [0.0]


@pytest.mark.parametrize(
    "retry_after",
    [
        "Sun, 06 Nov 1994 25:49:37 GMT",
        "Mon, 32 Nov 1994 08:49:37 GMT",
        # Email date syntax that is not a valid HTTP-date.
        "Sun, 06 Nov 1994 08:49 GMT",
        "Sun, 06 Nov 1994 08:49:39",
        "Sun, 06 Nov 1994 08:49:39 +0000",
        "6 Nov 1994 08:49:39 GMT",
        "Sun, 06 Nov 1994 08:49:61 GMT",
    ],
)
def test_uses_retry_pause_for_an_invalid_retry_after_date(
    monkeypatch: pytest.MonkeyPatch, use_responses_api: bool, retry_after: str
):
    assert _complete_recording_sleeps(monkeypatch, retry_after, use_responses_api) == [1.0]
