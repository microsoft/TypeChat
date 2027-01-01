"""
Tests for HttpxLanguageModel response-size limits and HTTP retries.

These use httpx.MockTransport to drive HttpxLanguageModel.complete without a real endpoint.
"""

import asyncio
import json
import time
from collections.abc import Callable, Sequence
from datetime import datetime
from pathlib import Path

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

_RETRY_AFTER_CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "testdata" / "retry-after.json").read_text(encoding="utf-8")
)


@pytest.fixture(params=[False, True], ids=["chat_completions", "responses"])
def use_responses_api(request: pytest.FixtureRequest) -> bool:
    return request.param


def _complete_recording_sleeps(
    monkeypatch: pytest.MonkeyPatch,
    use_responses_api: bool,
    now: str,
    retry_after: Sequence[str | None],
    *,
    max_attempts: int = 3,
    pause: float = 1.0,
) -> list[float]:
    timestamp = datetime.fromisoformat(now).timestamp()
    failures = [
        httpx.Response(429, headers={b"Retry-After": header.encode()} if header is not None else {})
        for header in retry_after
    ]
    calls = 0
    sleeps: list[float] = []

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls <= len(failures):
            return failures[calls - 1]
        return httpx.Response(200, json=_RESPONSES_PAYLOAD if use_responses_api else _completion_payload("Hello!"))

    async def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)

    monkeypatch.setattr("typechat._internal.model.asyncio.sleep", fake_sleep)
    monkeypatch.setattr(time, "time", lambda: timestamp)
    model = _make_model(handler, use_responses_api=use_responses_api)
    model.max_retry_attempts = max_attempts
    model.retry_pause_seconds = pause
    result = asyncio.run(model.complete("hi"))
    assert isinstance(result, typechat.Success)
    assert result.value == "Hello!"
    assert calls == len(failures) + 1
    return sleeps


@pytest.mark.parametrize(
    "now, retry_after, expected, max_attempts",
    [
        (now, case["header"], case["seconds"], case.get("maxAttempts", 3))
        for now, cases in _RETRY_AFTER_CASES.items()
        for case in cases
    ],
)
def test_retry_after(
    monkeypatch: pytest.MonkeyPatch,
    use_responses_api: bool,
    now: str,
    retry_after: str | None,
    expected: float,
    max_attempts: int,
):
    assert _complete_recording_sleeps(
        monkeypatch, use_responses_api, now, [retry_after], max_attempts=max_attempts
    ) == [expected]


def test_caps_each_retry_after_delay_independently(monkeypatch: pytest.MonkeyPatch, use_responses_api: bool):
    headers = ["9" * 40, "9" * 400, "Fri, 25 Dec 2026 15:00:10 GMT", "1.5"]
    assert _complete_recording_sleeps(
        monkeypatch, use_responses_api, "2026-12-25T15:00:00Z", headers, max_attempts=4, pause=0.75
    ) == [3.0, 3.0, 3.0, 0.75]
