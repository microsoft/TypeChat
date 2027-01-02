
from dataclasses import dataclass
from typing import Any, Generic, Literal, Tuple, TypeVar

from typechat import Failure, Success, TypeChatValidator, python_type_to_typescript_schema
from .utilities import TypeScriptSchemaSnapshotExtension

@dataclass
class TupleContainer:
    # The empty tuple can be annotated as tuple[()].
    empty_tuple: tuple[()]

    tuple_1: tuple[int]
    tuple_2: tuple[int, str]
    tuple_3: tuple[int, str] | tuple[float, str]


    # Arbitrary-length homogeneous tuples can be expressed using one type and an ellipsis, for example tuple[int, ...].
    arbitrary_length_1: tuple[int, ...]
    arbitrary_length_2: tuple[int, ...] | list[int]
    arbitrary_length_3: tuple[int, ...] | tuple[int, ...]
    arbitrary_length_4: tuple[int, ...] | tuple[float, ...]
    arbitrary_length_5: tuple[int, ...] | tuple[int]
    arbitrary_length_6: tuple[int, ...] | tuple[int] | tuple[int, int]
    union_elements: tuple[int | str, ...]
    nullable_elements: tuple[str | None, ...]
    literal_elements: tuple[Literal["yes", "no"], ...]
    nested_union_elements: tuple[tuple[int | str, ...], ...]

def test_tuples_1(snapshot: Any):
    assert python_type_to_typescript_schema(TupleContainer) == snapshot(extension_class=TypeScriptSchemaSnapshotExtension)


@dataclass
class BareTupleContainer:
    # A bare `Tuple` means `tuple[Any, ...]`, not the empty tuple.
    bare: Tuple # type: ignore
    nested: list[Tuple] # type: ignore
    empty: Tuple[()]

def test_bare_typing_tuple_is_any_length():
    result = python_type_to_typescript_schema(BareTupleContainer)

    assert result.errors == []
    assert "    bare: any[];\n" in result.typescript_schema_str
    assert "    nested: any[][];\n" in result.typescript_schema_str
    assert "    empty: [];\n" in result.typescript_schema_str

    validated = TypeChatValidator(BareTupleContainer).validate_object({"bare": [1, "a"], "nested": [[2]], "empty": []})
    assert isinstance(validated, Success)
    assert validated.value == BareTupleContainer(bare=(1, "a"), nested=[(2,)], empty=())


@dataclass
class EmptyStops:
    stops: tuple[()]


@dataclass
class FlexibleStops(EmptyStops):
    stops: Tuple # type: ignore


def test_bare_typing_tuple_can_redeclare_an_empty_tuple():
    result = python_type_to_typescript_schema(FlexibleStops)

    assert result.errors == []
    # `any[]` is not assignable to `[]`, so the inherited declaration has to be projected away.
    assert 'interface FlexibleStops extends Omit<EmptyStops, "stops"> {\n    stops: any[];\n}' in result.typescript_schema_str
    assert "interface EmptyStops {\n    stops: [];\n}" in result.typescript_schema_str

    data: dict[str, object] = {"stops": ["Lahore", "Multan"]}
    validated = TypeChatValidator(FlexibleStops).validate_object(data)
    assert isinstance(validated, Success)
    assert validated.value == FlexibleStops(stops=("Lahore", "Multan"))
    assert isinstance(TypeChatValidator(EmptyStops).validate_object(data), Failure)


@dataclass
class Segment:
    ends: tuple[int, int]


@dataclass
class Path(Segment):
    ends: tuple[int, ...] # type: ignore


def test_open_tuple_can_redeclare_a_fixed_length_tuple():
    result = python_type_to_typescript_schema(Path)

    assert result.errors == []
    assert 'interface Path extends Omit<Segment, "ends"> {\n    ends: number[];\n}' in result.typescript_schema_str


T = TypeVar("T")
Omit = TypeVar("Omit")


@dataclass
class Box(Generic[T]):
    value: T


@dataclass
class Wide:
    box: Box[str | int]


@dataclass
class Narrow(Wide, Generic[Omit]):
    box: Box[str] # type: ignore
    own: Omit


def test_compatible_redeclaration_keeps_a_plain_extends():
    result = python_type_to_typescript_schema(Narrow)

    # A projection would clash with the type parameter named `Omit`.
    assert result.errors == []
    assert "interface Narrow<Omit> extends Wide {\n    box: Box<string>;\n" in result.typescript_schema_str
