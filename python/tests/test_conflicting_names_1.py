from dataclasses import dataclass, make_dataclass
from typing import Any, Generic, TypedDict, TypeVar, cast
from unittest.mock import Mock

import pytest
from typing_extensions import TypeAliasType

from typechat import Success, TypeChatJsonTranslator, TypeChatValidator, python_type_to_typescript_schema
from .utilities import PyVersionedTypeScriptSchemaSnapshotExtension


def a():
    class C(TypedDict):
        my_attr_1: str
    return C


def b():
    class C(TypedDict):
        my_attr_2: int
    return C

A = a()
B = b()

class Derived(A, B): # type: ignore
    pass

def test_conflicting_names_1(snapshot: Any):
    assert python_type_to_typescript_schema(cast(type, Derived)) == snapshot(extension_class=PyVersionedTypeScriptSchemaSnapshotExtension)


@pytest.mark.parametrize("name", ["", "Bad-Name", "2nd", "a\nb", "interface", "number", "keyof"])
def test_invalid_declaration_names_are_reported(name: str) -> None:
    result = python_type_to_typescript_schema(make_dataclass(name, [("value", int)]))
    assert result.errors == [f"Invalid TypeScript type name {name!r}."]


def test_invalid_referenced_alias_is_reported() -> None:
    number = TypeAliasType("number", str)

    @dataclass
    class Data:
        label: number

    assert python_type_to_typescript_schema(Data).errors == ["Invalid TypeScript type name 'number'."]
    validator = TypeChatValidator(Data)
    assert isinstance(validator.validate_object({"label": "hello"}), Success)
    with pytest.raises(ValueError, match="Invalid TypeScript type name 'number'"):
        TypeChatJsonTranslator(Mock(), validator, Data)


def test_invalid_parameter_names_are_reported_in_their_declarations() -> None:
    string = TypeVar("string")

    @dataclass
    class Item(Generic[string]):
        value: string

    Items = TypeAliasType("Items", list[string], type_params=(string,))
    for target in (Item, Items):
        result = python_type_to_typescript_schema(target)
        assert result.errors == [f"Invalid TypeScript type parameter name 'string' in '{target.__name__}'."]


def test_duplicate_parameter_names_are_reported() -> None:
    T = TypeVar("T")
    Pair = TypeAliasType("Pair", tuple[T, T], type_params=(T, T))
    assert python_type_to_typescript_schema(Pair).errors == ["Duplicate TypeScript type parameter name 'T' in 'Pair'."]


def test_valid_type_names_and_quoted_fields_are_preserved() -> None:
    for name in ("type", "$Price", "\u0394\u0301_2", "A\u200dB"):
        Part = TypedDict("Part", {"part-number": int})
        Part.__name__ = name
        result = python_type_to_typescript_schema(Part)
        assert not result.errors
        assert result.typescript_schema_str == f'interface {name} {{\n    "part-number": number;\n}}\n'
