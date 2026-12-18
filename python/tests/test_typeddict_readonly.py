import inspect
from dataclasses import dataclass
from typing import Annotated, Generic, TypeVar

import pytest
from typing_extensions import NotRequired, ReadOnly, Required, TypedDict

from typechat import python_type_to_typescript_schema


class Profile(TypedDict):
    id: ReadOnly[int]
    nickname: NotRequired[ReadOnly[str]]
    bio: ReadOnly[NotRequired[str]]


def test_readonly_typeddict_fields() -> None:
    result = python_type_to_typescript_schema(Profile)
    assert result.errors == []
    assert result.typescript_schema_str == (
        "interface Profile {\n"
        "    id: number;\n"
        "    nickname?: string;\n"
        "    bio?: string;\n"
        "}\n"
    )


class Options(TypedDict, total=False):
    serial: Annotated[ReadOnly[Annotated[Required[int], "inner"]], "outer"]


def test_required_inside_nested_annotated_is_kept() -> None:
    result = python_type_to_typescript_schema(Options)
    assert result.errors == []
    assert "    // outer\n    serial: number;\n" in result.typescript_schema_str


class Draft(TypedDict, total=False):
    serial: ReadOnly[int]


class Issued(Draft):
    serial: ReadOnly[int]


def test_child_can_make_a_read_only_key_required() -> None:
    result = python_type_to_typescript_schema(Issued)
    assert result.errors == []
    assert "interface Issued extends Draft {\n    serial: number;\n}" in result.typescript_schema_str
    assert "interface Draft {\n    serial?: number;\n}" in result.typescript_schema_str


class OptionalBase(TypedDict, total=False):
    value: ReadOnly[int]


class RequiredBase(TypedDict):
    value: ReadOnly[int]


class RequiredByOneBase(OptionalBase, RequiredBase, total=False):  # type: ignore
    other: int


def test_inherited_required_key_stays_required_in_a_non_total_child() -> None:
    result = python_type_to_typescript_schema(RequiredByOneBase)
    assert result.errors == []
    assert (
        "interface RequiredByOneBase extends OptionalBase, RequiredBase {\n"
        "    value: number;\n"
        "    other?: number;\n"
        "}"
    ) in result.typescript_schema_str


class BooleanValue(RequiredBase):
    value: bool


def test_read_only_override_can_change_the_json_type() -> None:
    result = python_type_to_typescript_schema(BooleanValue)
    assert result.errors == []
    assert (
        'interface BooleanValue extends Omit<RequiredBase, "value"> {\n    value: boolean;\n}'
        in result.typescript_schema_str
    )
    assert "interface RequiredBase {\n    value: number;\n}" in result.typescript_schema_str


class RequiredBaseFirst(RequiredBase, OptionalBase, total=False):
    other: int


def test_reversed_bases_preserve_effective_requiredness() -> None:
    result = python_type_to_typescript_schema(RequiredBaseFirst)
    assert result.errors == []
    # Older typing_extensions includes the key in both sets; newer versions let the last base win.
    if "value" in RequiredBaseFirst.__required_keys__:
        assert (
            "interface RequiredBaseFirst extends RequiredBase, OptionalBase {\n"
            "    value: number;\n    other?: number;\n}"
        ) in result.typescript_schema_str
    else:
        assert (
            'interface RequiredBaseFirst extends Omit<RequiredBase, "value">, Omit<OptionalBase, "value"> {\n'
            "    value?: number;\n    other?: number;\n}"
        ) in result.typescript_schema_str


T = TypeVar("T")
U = TypeVar("U")


class Left(TypedDict, Generic[T]):
    value: ReadOnly[T]


class Right(TypedDict, Generic[U]):
    value: ReadOnly[U]


class Narrowed(Left[object], Generic[T]):
    value: ReadOnly[T]


class Inherited(Left[object], Generic[T]):
    other: T


@pytest.mark.parametrize("source_available", [True, False])
def test_read_only_redeclaration_uses_the_child_type_variable(
    monkeypatch: pytest.MonkeyPatch, source_available: bool
) -> None:
    if not source_available:
        def unavailable(_obj: object) -> tuple[list[str], int]:
            raise OSError("source unavailable")

        monkeypatch.setattr(inspect, "getsourcelines", unavailable)

    result = python_type_to_typescript_schema(Narrowed)
    assert result.errors == []
    assert 'interface Narrowed<T> extends Omit<Left<any>, "value"> {\n    value: T;\n}' in result.typescript_schema_str


def test_reusing_a_type_variable_does_not_redeclare_an_inherited_key() -> None:
    result = python_type_to_typescript_schema(Inherited)
    assert result.errors == []
    assert "interface Inherited<T> extends Left<any> {\n    other: T;\n}" in result.typescript_schema_str


class Numbers(Left[int], Right[int]):
    pass


class IntLeft(Left[int]):
    pass


class IntRight(Right[int]):
    pass


class IndirectNumbers(IntLeft, IntRight):
    pass


T_co = TypeVar("T_co", covariant=True)


class Box(TypedDict, Generic[T_co]):
    value: ReadOnly[T_co]


class AnyBox(Box[object]):
    pass


class IntBox(Box[int]):
    pass


class Combined(AnyBox, IntBox):
    pass


def test_shared_generic_ancestor_is_specialized_per_path() -> None:
    result = python_type_to_typescript_schema(Combined)
    assert result.errors == []
    assert (
        'interface Combined extends Omit<AnyBox, "value">, Omit<IntBox, "value"> {\n'
        "    value: number;\n}"
    ) in result.typescript_schema_str


class OtherIntBox(Box[int]):
    pass


class MatchingBoxes(IntBox, OtherIntBox):
    pass


@pytest.mark.parametrize(
    "py_type, bases",
    [
        (Numbers, "Left<number>, Right<number>"),
        (IndirectNumbers, "IntLeft, IntRight"),
        (MatchingBoxes, "IntBox, OtherIntBox"),
    ],
)
def test_matching_generic_bases_do_not_leak_their_type_parameters(py_type: type, bases: str) -> None:
    result = python_type_to_typescript_schema(py_type)
    assert result.errors == []
    assert f"interface {py_type.__name__} extends {bases} {{\n}}" in result.typescript_schema_str


def test_read_only_override_reports_shadowed_omit() -> None:
    class Omit(RequiredBase):
        value: bool

    result = python_type_to_typescript_schema(Omit)
    assert result.errors == [
        "Cannot use the schema type name 'Omit' when TypedDict inheritance requires TypeScript's built-in Omit utility."
    ]


class ReadOnlyListItem(TypedDict):
    values: list[ReadOnly[int]]


@dataclass
class ReadOnlyDataclassField:
    value: ReadOnly[int]  # type: ignore


class RepeatedReadOnly(TypedDict):
    value: ReadOnly[ReadOnly[int]]  # type: ignore


@pytest.mark.parametrize("py_type", [ReadOnlyListItem, ReadOnlyDataclassField, RepeatedReadOnly])
def test_read_only_outside_a_typeddict_item_is_an_error(py_type: type) -> None:
    result = python_type_to_typescript_schema(py_type)
    assert result.errors
