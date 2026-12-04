from typing import Annotated, Any

from httpx import URL
from typing_extensions import TypedDict, override

from typechat import Success, TypeChatValidator, python_type_to_typescript_schema


class DictMetadataBase(TypedDict):
    name: Annotated[str, {"description": "display name"}]


class DictMetadataChild(DictMetadataBase):
    count: int


class LeftBase(TypedDict):
    name: Annotated[str, {"description": "same"}]


class RightBase(TypedDict):
    name: Annotated[str, {"description": "same"}]


class IdenticalBasesChild(LeftBase, RightBase):
    count: int


class OneMetadataBase(TypedDict):
    name: Annotated[str, {"description": "one"}]


class OtherMetadataBase(TypedDict):
    name: Annotated[str, {"description": "other"}]


class ConflictingBasesChild(OneMetadataBase, OtherMetadataBase):
    count: int


def interface_body(target: type[Any]) -> str:
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = result.typescript_schema_str
    start = schema.index(f"interface {target.__name__}")
    return schema[start : schema.index("}\n", start)]


def test_inherited_field_with_dictionary_metadata() -> None:
    result = TypeChatValidator(DictMetadataChild).validate_object({"name": "demo", "count": 1})
    assert isinstance(result, Success)

    body = interface_body(DictMetadataChild)
    assert body.startswith("interface DictMetadataChild extends DictMetadataBase {\n")
    assert "    count: number;\n" in body
    assert "name" not in body
    assert "    name: string;\n" in interface_body(DictMetadataBase)


def test_identical_base_annotations_are_not_redeclared() -> None:
    body = interface_body(IdenticalBasesChild)
    assert "    count: number;\n" in body
    assert "name" not in body


def test_conflicting_base_annotations_are_redeclared() -> None:
    body = interface_body(ConflictingBasesChild)
    assert "    count: number;\n" in body
    assert "    name: string;\n" in body


class UrlMetadataBase(TypedDict):
    name: Annotated[str, URL("https://adatum.com/schema")]


class TextMetadataBase(TypedDict):
    name: Annotated[str, "Display name\nShown to the user."]


class HashablyDifferentChild(UrlMetadataBase, TextMetadataBase):
    count: int


class NeverCompared:
    """Metadata whose `__eq__` fails, to show it is not called for hints that hash differently."""

    def __init__(self, tag: str) -> None:
        super().__init__()
        self.tag = tag

    @override
    def __hash__(self) -> int:
        return hash(self.tag)

    @override
    def __eq__(self, other: object) -> bool:
        # Python 3.14 evaluates the annotations again inside get_type_hints, and typing's
        # cache compares the equal tag; only a different tag means the converter compared.
        if isinstance(other, NeverCompared) and other.tag == self.tag:
            return True
        message = "__eq__ ran for hints that hash differently"
        raise AssertionError(message)


class NeverComparedA(TypedDict):
    name: Annotated[str, NeverCompared("a")]


class NeverComparedB(TypedDict):
    name: Annotated[str, NeverCompared("b")]


class NeverComparedChild(NeverComparedA, NeverComparedB):
    count: int


class SameHash:
    """Metadata that always hashes alike, so only `__eq__` tells two of them apart."""

    def __init__(self, tag: str) -> None:
        super().__init__()
        self.tag = tag

    @override
    def __hash__(self) -> int:
        return 1

    @override
    def __eq__(self, other: object) -> bool:
        return isinstance(other, SameHash) and self.tag == other.tag


class SameHashX1(TypedDict):
    name: Annotated[str, SameHash("x")]


class SameHashX2(TypedDict):
    name: Annotated[str, SameHash("x")]


class SameHashY(TypedDict):
    name: Annotated[str, SameHash("y")]


class SameHashEqualChild(SameHashX1, SameHashX2):
    count: int


class SameHashDifferentChild(SameHashX1, SameHashY):
    count: int


def test_hashable_annotations_that_hash_differently_are_redeclared_without_comparing() -> None:
    # httpx.URL.__eq__ raises when it is given text that is not a URL.
    body = interface_body(HashablyDifferentChild)
    assert "    count: number;\n" in body
    assert "    name: string;\n" in body

    body = interface_body(NeverComparedChild)
    assert "    name: string;\n" in body


def test_annotations_with_equal_hashes_are_compared_with_equality() -> None:
    assert "name" not in interface_body(SameHashEqualChild)
    assert "    name: string;\n" in interface_body(SameHashDifferentChild)
