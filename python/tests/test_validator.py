import asyncio
import json
import types
from dataclasses import dataclass, field
from typing import Annotated, Literal, Never, cast

import pytest
from pydantic import BeforeValidator
from typing_extensions import TypedDict, override  # Pydantic rejects typing.TypedDict on Python 3.11

import typechat
import typechat._internal.validator as validator_module


@dataclass
class Example:
    a: str
    b: int
    c: bool


v = typechat.TypeChatValidator(Example)


def test_dict_valid_as_dataclass():
    r = v.validate_object({"a": "hello!", "b": 42, "c": True})
    assert r == typechat.Success(Example(a="hello!", b=42, c=True))


class BytesDiagnostic(TypedDict):
    value: Annotated[int, BeforeValidator(lambda v: v.encode() if isinstance(v, str) else v)]


def test_non_json_serializable_diagnostic_returns_failure():
    invalid = {"value": "bad"}
    result = typechat.TypeChatValidator(BytesDiagnostic).validate_object(invalid)

    assert isinstance(result, typechat.Failure)
    assert result.value is invalid
    assert "Validation path `value`" in result.message
    assert "<non-JSON bytes>" in result.message


def test_non_json_serializable_diagnostic_valid_input_still_succeeds():
    result = typechat.TypeChatValidator(BytesDiagnostic).validate_object({"value": 42})
    assert result == typechat.Success({"value": 42})


@dataclass
class UnsetField:
    # `init=False` leaves the attribute unset, so the generated `__repr__`
    # raises `AttributeError` if a diagnostic ever tries to format it.
    value: int = field(init=False)


def _returns_unset_dataclass(_value: object) -> UnsetField:
    return UnsetField()


class UnsetFieldDiagnostic(TypedDict):
    value: Annotated[int, BeforeValidator(_returns_unset_dataclass)]


def test_diagnostic_does_not_rely_on_user_defined_repr():
    invalid = {"value": "bad"}
    result = typechat.TypeChatValidator(UnsetFieldDiagnostic).validate_object(invalid)

    assert isinstance(result, typechat.Failure)
    assert result.value is invalid
    assert "Validation path `value`" in result.message
    assert "<non-JSON UnsetField>" in result.message
    assert "Input should be a valid integer" in result.message


def test_json_serializable_diagnostic_keeps_json_formatting():
    invalid = {"a": "hello!", "b": "pending", "c": True}
    result = v.validate_object(invalid)

    assert isinstance(result, typechat.Failure)
    assert result.value is invalid
    assert "Validation path `b`" in result.message
    assert 'failed for value `"pending"`' in result.message


def test_recursion_error_while_formatting_diagnostic_returns_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    def raise_recursion_error(_value: object) -> Never:
        msg = "maximum recursion depth exceeded while encoding"
        raise RecursionError(msg)

    # Only replace the module's reference so the global `json` module is untouched.
    monkeypatch.setattr(validator_module, "json", types.SimpleNamespace(dumps=raise_recursion_error))

    invalid = {"a": "hello!", "b": "pending", "c": True}
    result = v.validate_object(invalid)

    assert isinstance(result, typechat.Failure)
    assert result.value is invalid
    assert "Validation path `b`" in result.message
    assert "<non-JSON str>" in result.message


@pytest.mark.parametrize(
    "encoded",
    [
        pytest.param(r'{"a":"\ud800","b":42,"c":true}', id="high-surrogate"),
        pytest.param(r'{"a":"\udfff","b":42,"c":true}', id="low-surrogate"),
        pytest.param(r'{"a":"before\ud800after","b":42,"c":true}', id="unpaired-in-text"),
    ],
)
def test_json_serialization_rejection_returns_failure(encoded: str) -> None:
    # A caller can pass ordinary dict/str values decoded by Python's JSON
    # module. The strict UTF-8 serialization step rejects these strings.
    invalid = json.loads(encoded)

    result = v.validate_object(invalid)

    assert isinstance(result, typechat.Failure)
    assert result.has_value
    assert result.value is invalid
    assert result.response_text is None
    assert "serializ" in result.message.lower()


@pytest.mark.parametrize(
    ("encoded", "expected"),
    [
        pytest.param(r'{"a":"hello!","b":42,"c":true}', "hello!", id="ascii"),
        pytest.param(r'{"a":"\u4e2d\u6587","b":42,"c":true}', "中文", id="unicode"),
        pytest.param(r'{"a":"\ud83d\ude00","b":42,"c":true}', "😀", id="surrogate-pair"),
    ],
)
def test_json_serialization_valid_unicode_is_preserved(encoded: str, expected: str) -> None:
    assert v.validate_object(json.loads(encoded)) == typechat.Success(Example(a=expected, b=42, c=True))


@pytest.mark.parametrize("value", [b"hello!", "中文".encode()])
def test_json_serialization_valid_utf8_bytes_still_succeed(value: bytes) -> None:
    assert v.validate_object({"a": value, "b": 42, "c": True}) == typechat.Success(
        Example(a=value.decode(), b=42, c=True)
    )


def _raises_runtime_error(_value: object) -> Never:
    message = "unexpected error raised by a validator"
    raise RuntimeError(message)


class ValidatorRuntimeError(TypedDict):
    value: Annotated[int, BeforeValidator(_raises_runtime_error)]


def test_unexpected_validation_errors_keep_their_behavior() -> None:
    # Only the entry serialization is handled; errors from a custom validator
    # must not be mistaken for an input-serialization failure.
    validator = typechat.TypeChatValidator(ValidatorRuntimeError)
    with pytest.raises(RuntimeError, match="raised by a validator"):
        validator.validate_object({"value": 42})


class SizedOrder(TypedDict):
    size: Literal["small", "large"]


def test_diagnostics_keep_non_ascii_values_as_written():
    result = typechat.TypeChatValidator(SizedOrder).validate_object({"size": "café grande ☕"})
    assert isinstance(result, typechat.Failure)
    assert result.message == (
        "Validation path `size` failed for value `\"café grande ☕\"` because:\n"
        "  Input should be 'small' or 'large'"
    )


def test_diagnostics_still_escape_json_control_characters_and_ascii_is_unchanged():
    result = typechat.TypeChatValidator(SizedOrder).validate_object({"size": "huge\n\"xl\""})
    assert isinstance(result, typechat.Failure)
    assert result.message == (
        "Validation path `size` failed for value `\"huge\\n\\\"xl\\\"\"` because:\n"
        "  Input should be 'small' or 'large'"
    )


class _RecordingModel(typechat.TypeChatLanguageModel):
    def __init__(self, replies: list[str]):
        super().__init__()
        self.replies = replies
        self.prompts: list[object] = []

    @override
    async def complete(self, prompt: str | list[typechat.PromptSection]) -> typechat.Result[str]:
        self.prompts.append(prompt)
        return typechat.Success(self.replies[len(self.prompts) - 1])


def test_repair_prompt_shows_non_ascii_values_as_written():
    model = _RecordingModel(['{"size": "café grande ☕"}', '{"size": "large"}'])
    translator = typechat.TypeChatJsonTranslator(model, typechat.TypeChatValidator(SizedOrder), SizedOrder)
    assert asyncio.run(translator.translate("a big coffee")) == typechat.Success({"size": "large"})
    repair = cast(list[typechat.PromptSection], model.prompts[1])[-1]
    assert repair["role"] == "user"
    assert "`\"café grande ☕\"`" in cast(str, repair["content"])
    assert "\\u00e9" not in cast(str, repair["content"])
