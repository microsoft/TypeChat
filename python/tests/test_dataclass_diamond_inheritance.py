import shutil
import subprocess
from dataclasses import InitVar, dataclass, field, make_dataclass
from pathlib import Path
from typing import Any, Generic, Literal, Never, TypedDict, TypeVar

import pytest
from pydantic import TypeAdapter, ValidationError
from typing_extensions import TypeAliasType

from typechat import python_type_to_typescript_schema

T = TypeVar("T")
Omit = TypeVar("Omit")


@dataclass
class InitVariableBase:
    value: InitVar[int]


@dataclass
class UnchangedInitVariable(InitVariableBase):
    pass


@dataclass
class ChangedInitVariable(InitVariableBase):
    value: InitVar[str]  # type: ignore


@dataclass
class InitVariableDiamond(UnchangedInitVariable, ChangedInitVariable):
    pass


@dataclass
class InitVariableDiamondChangedFirst(ChangedInitVariable, UnchangedInitVariable):  # type: ignore
    pass


@dataclass
class ChangedToField(InitVariableBase):
    value: str  # type: ignore


@dataclass
class InitVariableOverFieldDiamond(UnchangedInitVariable, ChangedToField):
    pass


@dataclass
class DiamondDescendant(InitVariableOverFieldDiamond):
    value: str


@dataclass
class FieldBase:
    value: int


@dataclass
class UnchangedField(FieldBase):
    pass


@dataclass
class ChangedField(FieldBase):
    value: str  # type: ignore


@dataclass
class FieldDiamond(UnchangedField, ChangedField):
    pass


@dataclass
class UnionFieldBase:
    value: int | str


@dataclass
class UnchangedUnionField(UnionFieldBase):
    pass


@dataclass
class NarrowedUnionField(UnionFieldBase):
    value: str  # type: ignore


@dataclass
class NarrowedUnionFieldDiamond(UnchangedUnionField, NarrowedUnionField):
    pass


@dataclass
class AgreeingLeft:
    value: int


@dataclass
class AgreeingRight:
    value: int


@dataclass
class AgreeingFields(AgreeingLeft, AgreeingRight):
    pass


@dataclass
class FloatRight:
    value: float


@dataclass
class NumberFields(AgreeingLeft, FloatRight):  # type: ignore
    pass


@dataclass
class ReorderedUnionRight:
    value: str | int


@dataclass
class ReorderedUnionFields(UnionFieldBase, ReorderedUnionRight):
    pass


Bottom = TypeAliasType("Bottom", Never)
Top = TypeAliasType("Top", Any)
Identity = TypeAliasType("Identity", T, type_params=(T,))
aliased_fields: list[tuple[str, object]] = [
    ("direct", Bottom),
    ("both", Bottom | Never),
    ("bound", Identity[Never]),
    ("mixed", Bottom | str),
]
AnyFields = make_dataclass("AnyFields", [("direct", Any), ("both", Any), ("bound", Any), ("mixed", int | Top)])
AliasedFields = make_dataclass("AliasedFields", aliased_fields)
AnyWins = make_dataclass("AnyWins", [], bases=(AnyFields, AliasedFields))


@dataclass
class NestedLiteralLeft:
    value: Literal["a", "z"] | Literal["b", "c"]


@dataclass
class FlatLiteralRight:
    value: Literal["a", "b", "c", "z"]


@dataclass
class GenericFieldBase(Generic[T]):
    value: T


@dataclass
class IntGenericField(GenericFieldBase[int]):
    pass


@dataclass
class AgreeingGenericFields(IntGenericField, AgreeingRight):
    pass


@dataclass
class DefaultedLeft:
    value: int = 0


@dataclass
class DefaultWinsOverRequired(DefaultedLeft, AgreeingRight):
    pass


@dataclass
class UndecoratedInitVariableBase:
    value: InitVar[int]


class UndecoratedInitVariable(UndecoratedInitVariableBase):
    # Not decorated, so it creates no field of its own.
    value: InitVar[str]  # type: ignore


@dataclass
class UndecoratedUnchangedInitVariable(UndecoratedInitVariable):
    pass


@dataclass
class UndecoratedChangedInitVariable(UndecoratedInitVariable):
    value: InitVar[int]  # type: ignore


@dataclass
class UndecoratedInitVariableDiamond(UndecoratedUnchangedInitVariable, UndecoratedChangedInitVariable):
    pass


class UndecoratedField(UnionFieldBase):
    value: str  # type: ignore


@dataclass
class UndecoratedUnchangedField(UndecoratedField):
    pass


@dataclass
class ComputedOnly:
    value: "MissingType" = field(init=False)  # type: ignore


@dataclass
class InputOverComputedDiamond(UnchangedField, ComputedOnly):
    pass


@dataclass
class GenericInitVariableBase(Generic[T]):
    value: InitVar[T]


@dataclass
class UnchangedGenericInitVariable(GenericInitVariableBase[int]):
    pass


@dataclass
class ChangedGenericInitVariable(GenericInitVariableBase[int]):
    value: InitVar[str]  # type: ignore


@dataclass
class GenericInitVariableDiamond(UnchangedGenericInitVariable, ChangedGenericInitVariable):
    pass


@dataclass
class QuotedTarget:
    name: str


@dataclass
class QuotedInitVariableBase:
    value: InitVar["list[QuotedTarget]"]


@dataclass
class UnchangedQuotedInitVariable(QuotedInitVariableBase):
    pass


@dataclass
class ChangedQuotedInitVariable(QuotedInitVariableBase):
    value: InitVar[str]  # type: ignore


@dataclass
class QuotedInitVariableDiamond(UnchangedQuotedInitVariable, ChangedQuotedInitVariable):
    pass


@dataclass
class StringField:
    value: str


@dataclass
class NarrowWins(StringField, UnionFieldBase, Generic[Omit]):  # type: ignore
    other: Omit


@dataclass
class OptionalField:
    value: int | str = 0


@dataclass
class RequiredWinsOverDefault(StringField, OptionalField, Generic[Omit]):  # type: ignore
    other: Omit


@dataclass
class Animal:
    kind: str
    parent: "Animal | None"


@dataclass
class Dog(Animal):
    kind: Literal["dog"]  # type: ignore
    parent: "Dog | None"  # type: ignore
    age: int = 0


class AnimalKind(TypedDict):
    kind: str


@dataclass
class NestedNarrow:
    values: list[Literal["a", 1]]
    pair: tuple[int, str]
    names: dict[str, None]
    pet: Dog
    label: Dog
    anything: str


@dataclass
class NestedWide:
    values: list[str | int]
    pair: list[int | str]
    names: dict[str, str | None]
    pet: Animal
    label: AnimalKind
    anything: int | Any


@dataclass
class NestedNarrowWins(NestedNarrow, NestedWide, Generic[Omit]):  # type: ignore
    other: Omit


@dataclass
class NestedWideWins(NestedWide, NestedNarrow):  # type: ignore
    pass


@dataclass
class CyclicNarrow:
    # The inner class is compared first, while the outer one is still assumed to agree.
    inner: "CyclicNarrowInner"
    value: int


@dataclass
class CyclicNarrowInner:
    outer: CyclicNarrow


@dataclass
class CyclicWide:
    inner: "CyclicWideInner"
    value: str


@dataclass
class CyclicWideInner:
    outer: CyclicWide


@dataclass
class CyclicLeft:
    first: CyclicNarrow
    second: CyclicNarrowInner


@dataclass
class CyclicRight:
    first: CyclicWide
    second: CyclicWideInner


@dataclass
class CyclicFields(CyclicLeft, CyclicRight):  # type: ignore
    pass


# A class with the name of the type parameter `T`.
SameNameAsParameter = make_dataclass("T", [("note", str)])
SameNameField = make_dataclass("SameNameField", [("value", SameNameAsParameter)])


@dataclass
class SameNameFields(GenericFieldBase[T], SameNameField, Generic[T]):  # type: ignore
    pass


def interface_body(target: type[Any]) -> str:
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = result.typescript_schema_str
    start = schema.index(f"interface {target.__name__}")
    return schema[start : schema.index("}\n", start)]


def accepts(target: type[Any], value: object) -> bool:
    try:
        TypeAdapter(target).validate_python({"value": value})
    except ValidationError:
        return False
    return True


@pytest.mark.parametrize(
    ("target", "expected", "accepted", "rejected"),
    [
        (InitVariableDiamond, "number", 1, "text"),
        (InitVariableDiamondChangedFirst, "string", "text", 1),
        (FieldDiamond, "number", 1, "text"),
        (NarrowedUnionFieldDiamond, "number | string", 1, None),
        (UndecoratedInitVariableDiamond, "number", 1, "text"),
    ],
)
def test_diamond_uses_the_type_of_the_winning_field(
    target: type[Any], expected: str, accepted: object, rejected: object
) -> None:
    assert f"    value: {expected};\n" in interface_body(target)
    assert accepts(target, accepted)
    assert not accepts(target, rejected)


def test_diamond_applies_the_type_arguments_of_the_winning_field() -> None:
    assert "    value: number;\n" in interface_body(GenericInitVariableDiamond)


def test_diamond_resolves_a_quoted_type_where_the_winning_field_is_declared() -> None:
    assert "    value: QuotedTarget[];\n" in interface_body(QuotedInitVariableDiamond)


def test_diamond_projects_the_losing_init_variable_away() -> None:
    assert interface_body(InitVariableDiamond).startswith(
        'interface InitVariableDiamond extends Omit<UnchangedInitVariable, "value">, Omit<ChangedInitVariable, "value"> {\n'
    )


def test_descendant_sees_the_winning_init_variable_of_a_diamond() -> None:
    assert "    value: number;\n" in interface_body(InitVariableOverFieldDiamond)
    body = interface_body(DiamondDescendant)
    assert body.startswith('interface DiamondDescendant extends Omit<InitVariableOverFieldDiamond, "value"> {\n')
    assert "    value: string;\n" in body


@pytest.mark.parametrize(
    ("target", "header"),
    [
        (
            NarrowedUnionFieldDiamond,
            'interface NarrowedUnionFieldDiamond extends UnchangedUnionField, Omit<NarrowedUnionField, "value"> {\n',
        ),
        (
            DefaultWinsOverRequired,
            'interface DefaultWinsOverRequired extends DefaultedLeft, Omit<AgreeingRight, "value"> {\n',
        ),
        (AgreeingFields, "interface AgreeingFields extends AgreeingLeft, AgreeingRight {\n"),
        (NumberFields, "interface NumberFields extends AgreeingLeft, FloatRight {\n"),
        (ReorderedUnionFields, "interface ReorderedUnionFields extends UnionFieldBase, ReorderedUnionRight {\n"),
        (AnyWins, 'interface AnyWins extends AnyFields, Omit<AliasedFields, "direct" | "both" | "bound"> {\n'),
        (AgreeingGenericFields, "interface AgreeingGenericFields extends IntGenericField, AgreeingRight {\n"),
    ],
)
def test_diamond_projects_the_losing_field_away_only_where_it_differs(target: type[Any], header: str) -> None:
    assert interface_body(target).startswith(header)


@pytest.mark.parametrize(
    ("left", "right"),
    [
        (AgreeingLeft, AgreeingRight),
        (AgreeingLeft, FloatRight),
        (UnionFieldBase, ReorderedUnionRight),
        (NestedLiteralLeft, FlatLiteralRight),
    ],
)
def test_agreeing_bases_do_not_need_the_omit_utility(left: type[Any], right: type[Any]) -> None:
    @dataclass
    class Omit(left, right):
        pass

    assert not python_type_to_typescript_schema(Omit).errors


@pytest.mark.parametrize(
    ("target", "header"),
    [
        (NarrowWins, "interface NarrowWins<Omit> extends StringField, UnionFieldBase {\n"),
        (RequiredWinsOverDefault, "interface RequiredWinsOverDefault<Omit> extends StringField, OptionalField {\n"),
        (NestedNarrowWins, "interface NestedNarrowWins<Omit> extends NestedNarrow, NestedWide {\n"),
        (
            NestedWideWins,
            'interface NestedWideWins extends NestedWide, Omit<NestedNarrow, "values" | "pair" | "names" | "pet" | "label"> {\n',
        ),
    ],
)
def test_compatible_narrowing_keeps_direct_inheritance(target: type[Any], header: str) -> None:
    assert interface_body(target).startswith(header)


@pytest.mark.parametrize(("narrow_leaf", "projected"), [(str, False), (bytes, True)])
def test_comparing_bases_looks_at_each_pair_of_nested_classes_once(narrow_leaf: type[Any], projected: bool) -> None:
    # Each class has the one before it in two fields, so following every path would take 2 ** 40 comparisons.
    narrow, wide = make_dataclass("Narrow0", [("value", narrow_leaf)]), make_dataclass("Wide0", [("value", str | int)])
    for level in range(1, 41):
        narrow = make_dataclass(f"Narrow{level}", [("left", narrow), ("right", narrow)])
        wide = make_dataclass(f"Wide{level}", [("left", wide), ("right", wide)])
    left, right = make_dataclass("Left", [("value", narrow)]), make_dataclass("Right", [("value", wide)])
    target = make_dataclass("Nested", [], bases=(left, right))

    schema = python_type_to_typescript_schema(target).typescript_schema_str
    assert ('extends Left, Omit<Right, "value"> {' in schema) is projected


def test_a_type_parameter_differs_from_a_class_of_the_same_name() -> None:
    assert interface_body(SameNameFields).startswith(
        'interface SameNameFields<T> extends GenericFieldBase<T>, Omit<SameNameField, "value"> {\n'
    )


def test_a_failed_comparison_drops_what_rested_on_it() -> None:
    assert interface_body(CyclicFields).startswith(
        'interface CyclicFields extends CyclicLeft, Omit<CyclicRight, "first" | "second"> {\n'
    )


def test_agreeing_bases_allow_a_type_parameter_named_omit() -> None:
    @dataclass
    class GenericNumberFields(AgreeingLeft, FloatRight, Generic[Omit]):  # type: ignore
        other: Omit

    assert not python_type_to_typescript_schema(GenericNumberFields).errors


@pytest.mark.parametrize(
    ("target", "expected"),
    [(UndecoratedInitVariable, "string"), (UndecoratedField, "string")],
)
def test_undecorated_subclass_keeps_its_own_input_annotation(target: type[Any], expected: str) -> None:
    assert f"    value: {expected};\n" in interface_body(target)


@pytest.mark.parametrize(
    ("target", "header", "expected"),
    [
        (
            UndecoratedUnchangedInitVariable,
            'interface UndecoratedUnchangedInitVariable extends Omit<UndecoratedInitVariable, "value"> {\n',
            "number",
        ),
        (
            UndecoratedUnchangedField,
            'interface UndecoratedUnchangedField extends Omit<UndecoratedField, "value"> {\n',
            "number | string",
        ),
    ],
)
def test_decorated_subclass_of_an_undecorated_class_uses_the_inherited_field(
    target: type[Any], header: str, expected: str
) -> None:
    # The undecorated class annotates the name again but creates no field, so the
    # constructor still takes the type of the field its own base declares.
    body = interface_body(target)
    assert body.startswith(header)
    assert f"    value: {expected};\n" in body
    assert accepts(target, 1)


def test_diamond_does_not_resolve_the_computed_annotation_of_the_losing_field() -> None:
    body = interface_body(InputOverComputedDiamond)
    assert body.startswith("interface InputOverComputedDiamond extends UnchangedField, ComputedOnly {\n")
    assert "    value: number;\n" in body


def test_comparing_bases_keeps_the_error_of_an_unresolved_init_variable() -> None:
    @dataclass
    class Wrapped(Generic[T]):
        seed: InitVar["MissingType"]  # type: ignore
        computed: T = field(init=False)

    @dataclass
    class WrappedLeft:
        value: Wrapped[int]

    @dataclass
    class WrappedRight:
        value: Wrapped[str]

    @dataclass
    class WrappedFields(WrappedLeft, WrappedRight):  # type: ignore
        pass

    assert python_type_to_typescript_schema(WrappedFields).errors == [
        "Cannot resolve 'MissingType' in the InitVar annotation of 'Wrapped.seed'."
    ]


_TSC = Path(__file__).parents[1] / "node_modules" / "typescript" / "bin" / "tsc"


@pytest.mark.parametrize(
    "target",
    [
        InitVariableDiamond,
        InitVariableDiamondChangedFirst,
        DiamondDescendant,
        NarrowedUnionFieldDiamond,
        DefaultWinsOverRequired,
        AgreeingFields,
        NumberFields,
        ReorderedUnionFields,
        AnyWins,
        AgreeingGenericFields,
        NarrowWins,
        RequiredWinsOverDefault,
        NestedNarrowWins,
        NestedWideWins,
        CyclicFields,
        SameNameFields,
        UndecoratedInitVariable,
        UndecoratedUnchangedInitVariable,
        UndecoratedInitVariableDiamond,
        UndecoratedField,
        UndecoratedUnchangedField,
        InputOverComputedDiamond,
        GenericInitVariableDiamond,
        QuotedInitVariableDiamond,
    ],
)
def test_diamond_schema_compiles(target: type[Any], tmp_path: Path) -> None:
    node = shutil.which("node")
    if node is None or not _TSC.exists():
        pytest.skip("TypeScript is not installed; run `npm ci` in the python directory.")
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = tmp_path / "schema.ts"
    schema.write_text(result.typescript_schema_str, encoding="utf-8")
    completed = subprocess.run(
        [node, str(_TSC), "--strict", "--noEmit", str(schema)],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
