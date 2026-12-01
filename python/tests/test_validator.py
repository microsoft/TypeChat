import types
from dataclasses import dataclass, field
from typing import Annotated, Generic, Never, TypeVar

import pytest
from pydantic import BeforeValidator
from typing_extensions import TypedDict  # Pydantic rejects typing.TypedDict on Python 3.11

import typechat
import typechat._internal.validator as validator_module

# ---------------------------------------------------------------------------
# Fixtures for inherited-generic-dataclass tests (issue #550)
# ---------------------------------------------------------------------------

_T = TypeVar("_T")
_U = TypeVar("_U")


@dataclass
class _Box(Generic[_T]):
    item: _T


@dataclass
class _IntBox(_Box[int]):
    label: str = "default"


@dataclass
class _ListBox(_Box[list[_U]], Generic[_U]):
    own: _U | None = None


@dataclass
class _StrListBox(_ListBox[str]):
    pass


@dataclass
class _IntBoxChild(_IntBox):
    extra: str = "child"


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


# ---------------------------------------------------------------------------
# Tests for inherited-generic-dataclass validation (issue #550)
# ---------------------------------------------------------------------------

class TestInheritedGenericDataclass:
    """
    TypeChatValidator must enforce the concrete types of fields that are
    inherited from a specialised generic base class.  For example, given::

        @dataclass
        class Box(Generic[T]):
            item: T

        @dataclass
        class IntBox(Box[int]):
            pass

    ``TypeChatValidator(IntBox).validate_object({"item": "bad"})`` must return a
    ``Failure`` because ``"bad"`` is not an ``int``, even though Pydantic's default
    ``TypeAdapter(IntBox)`` schema does not constrain the type of ``item``.
    """

    # -- _IntBox (Box[int]) --------------------------------------------------

    def test_intbox_valid_int(self) -> None:
        v = typechat.TypeChatValidator(_IntBox)
        result = v.validate_object({"item": 2})
        assert result == typechat.Success(_IntBox(item=2))

    def test_intbox_valid_int_with_label(self) -> None:
        v = typechat.TypeChatValidator(_IntBox)
        result = v.validate_object({"item": 42, "label": "hi"})
        assert result == typechat.Success(_IntBox(item=42, label="hi"))

    def test_intbox_rejects_string_for_int_field(self) -> None:
        """A string must NOT be accepted for a field specialised to int."""
        v = typechat.TypeChatValidator(_IntBox)
        result = v.validate_object({"item": "bad", "label": "x"})
        assert isinstance(result, typechat.Failure)
        assert "item" in result.message

    def test_intbox_rejects_float_for_int_field(self) -> None:
        v = typechat.TypeChatValidator(_IntBox)
        result = v.validate_object({"item": 1.5, "label": "x"})
        assert isinstance(result, typechat.Failure)
        assert "item" in result.message

    def test_intbox_missing_required_field_returns_failure(self) -> None:
        v = typechat.TypeChatValidator(_IntBox)
        result = v.validate_object({"label": "x"})
        assert isinstance(result, typechat.Failure)

    # -- _StrListBox (ListBox[str], which is Box[list[str]]) -----------------

    def test_strlistbox_valid(self) -> None:
        v = typechat.TypeChatValidator(_StrListBox)
        result = v.validate_object({"item": ["a", "b"]})
        assert result == typechat.Success(_StrListBox(item=["a", "b"]))

    def test_strlistbox_rejects_int_elements(self) -> None:
        """Elements of the list must be strings, not ints."""
        v = typechat.TypeChatValidator(_StrListBox)
        result = v.validate_object({"item": [1, 2]})
        assert isinstance(result, typechat.Failure)

    # -- _IntBoxChild (IntBox child class) -----------------------------------

    def test_intboxchild_valid(self) -> None:
        v = typechat.TypeChatValidator(_IntBoxChild)
        result = v.validate_object({"item": 7})
        assert result == typechat.Success(_IntBoxChild(item=7))

    def test_intboxchild_rejects_string_for_int_field(self) -> None:
        v = typechat.TypeChatValidator(_IntBoxChild)
        result = v.validate_object({"item": "bad"})
        assert isinstance(result, typechat.Failure)
        assert "item" in result.message

    # -- return type is the original class, not a resolved copy --------------

    def test_intbox_success_returns_original_type(self) -> None:
        """The Success value must be an instance of IntBox, not a resolved copy."""
        v = typechat.TypeChatValidator(_IntBox)
        result = v.validate_object({"item": 3})
        assert isinstance(result, typechat.Success)
        assert type(result.value) is _IntBox

    def test_strlistbox_success_returns_original_type(self) -> None:
        v = typechat.TypeChatValidator(_StrListBox)
        result = v.validate_object({"item": ["x"]})
        assert isinstance(result, typechat.Success)
        assert type(result.value) is _StrListBox
