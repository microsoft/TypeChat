from typing import Annotated, Any

from typing_extensions import TypedDict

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
