from collections.abc import Mapping, MutableMapping
from dataclasses import InitVar, dataclass, field, make_dataclass
from enum import Enum
import json
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Annotated, Any, Generic, Literal, NewType, Optional, TypeVar, cast

import pytest
from typing_extensions import NotRequired, ReadOnly, Self, TypeAliasType, TypedDict, get_origin

from typechat import Failure, Success, TypeChatValidator, python_type_to_typescript_schema
from typechat._internal.ts_conversion import python_type_to_ts_nodes

T = TypeVar("T")


class Color(str, Enum):
    RED = "red"
    BLUE = "blue"


Size = TypeAliasType("Size", Literal["small", "large"])
SizeId = NewType("SizeId", Literal["small", "large"])  # type: ignore
SizeOverId = TypeAliasType("SizeOverId", SizeId)  # type: ignore
IdOverSize = NewType("IdOverSize", Size)  # type: ignore
Same = TypeAliasType("Same", T, type_params=(T,))
Sizes = TypeAliasType("Sizes", Same[Literal["small", "large"]], type_params=(T,))
Either = TypeAliasType("Either", Literal["small"] | T, type_params=(T,))
Counts = TypeAliasType("Counts", dict[T, int], type_params=(T,))


class Stock(TypedDict):
    counts: dict[Literal["small", "large"], int]


class AliasStock(TypedDict):
    counts: dict[Size, int]


class GenericAliasStock(TypedDict):
    counts: dict[Either[Literal["large"]], int]


class NestedAliasStock(TypedDict):
    counts: dict[Either[Either[Either[Literal["large"]]]], int]


class UnionStock(TypedDict):
    counts: dict[Literal["small"] | Literal["large"], int]


class AnnotatedStock(TypedDict):
    counts: Mapping[Annotated[Literal["small", "large"], "The size"], int]


class MutableStock(TypedDict):
    counts: MutableMapping[Literal["small", "large"], int]


class NewTypeStock(TypedDict):
    counts: dict[SizeId, int]  # type: ignore


class AliasOverNewTypeStock(TypedDict):
    counts: dict[SizeOverId, int]


class NewTypeOverAliasStock(TypedDict):
    counts: dict[Annotated[IdOverSize, "The size"], int]  # type: ignore


@dataclass
class DataclassStock:
    counts: dict[Literal["small", "large"], int]


STOCKS: list[tuple[type[Any], str]] = [
    (Stock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (AliasStock, "globalThis.Partial<Record<Size, number>>"),
    (GenericAliasStock, 'globalThis.Partial<Record<Either<"large">, number>>'),
    (NestedAliasStock, 'globalThis.Partial<Record<Either<Either<Either<"large">>>, number>>'),
    (UnionStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (AnnotatedStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (MutableStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (NewTypeStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (AliasOverNewTypeStock, "globalThis.Partial<Record<SizeOverId, number>>"),
    (NewTypeOverAliasStock, "globalThis.Partial<Record<Size, number>>"),
    (DataclassStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
]


@pytest.mark.parametrize(("target", "expected"), STOCKS)
def test_literal_keys_match_the_validator(target: type[Any], expected: str) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert f"    counts: {expected};\n" in result.typescript_schema_str

    validator = TypeChatValidator(target)
    # Every key is optional, but no other key is allowed.
    for counts in ({}, {"small": 1}, {"small": 1, "large": 2}):
        assert isinstance(validator.validate_object({"counts": counts}), Success)
    assert isinstance(validator.validate_object({"counts": {"medium": 1}}), Failure)


def test_enum_members_are_string_literal_keys() -> None:
    target = TypedDict("target", {"counts": dict[Literal[Color.RED], int]})
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert '    counts: globalThis.Partial<Record<"red", number>>;\n' in result.typescript_schema_str
    assert isinstance(TypeChatValidator(target).validate_object({"counts": {"red": 1}}), Success)


class OtherKeys(TypedDict):
    text: dict[str, int]
    text_or_literal: dict[str | Literal["small"], int]
    number: dict[int, int]
    mixed: dict[Literal["small", 1], int]


def test_other_keys_are_unchanged() -> None:
    result = python_type_to_typescript_schema(OtherKeys)
    assert result.errors == []
    assert result.typescript_schema_str == (
        "interface OtherKeys {\n"
        "    text: Record<string, number>;\n"
        "    text_or_literal: Record<string, number>;\n"
        "    number: Record<number, number>;\n"
        "    mixed: Record<string, number>;\n"
        "}\n"
    )


def recursive_alias(source: str) -> Any:
    if sys.version_info < (3, 12):
        pytest.skip("requires python 3.12 or higher")

    namespace: dict[str, Any] = {"Literal": Literal}
    exec(source, namespace)
    return namespace["Loop"]


@pytest.mark.parametrize(
    ("source", "argument"),
    [
        ("type Loop = Literal['small'] | Loop", None),
        ("type Loop[T] = Literal['small'] | Loop[list[T]]", str),
    ],
)
def test_recursive_key_alias_keeps_text_keys(source: str, argument: Any) -> None:
    alias = recursive_alias(source)
    key: Any = alias[argument] if argument else alias
    target = TypedDict("target", {"counts": dict[key, int]})  # type: ignore
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert "    counts: Record<string, number>;\n" in result.typescript_schema_str


@pytest.mark.parametrize(
    ("source", "new_type"),
    [
        ("type Loop[T] = Literal['small'] | Loop[list[T]]", int),
        ("type Same[T] = T; type Loop[T] = Literal['small'] | Same[Loop[list[T]]]", int),
        # Both sides keep growing here.
        ("type Loop[T] = list[Loop[list[T]]]", None),
        ("type Loop[Loop] = list[Again[list[Loop]]]; Again = Loop", None),
    ],
)
def test_comparing_a_growing_recursive_alias_ends(source: str, new_type: Any) -> None:
    alias = recursive_alias(source)
    base = make_dataclass("Base", [("value", alias[str])])
    result = python_type_to_typescript_schema(make_dataclass("Child", [("value", new_type or alias[int])], bases=(base,)))
    assert result.errors == []
    assert 'interface Child extends Omit<Base, "value"> {\n' in result.typescript_schema_str


@dataclass
class ComputedValue(Generic[T]):
    value: int
    computed: T = field(init=False)


@pytest.mark.parametrize(
    "definition",
    [
        "Annotated[T, Unused]",
        # The schema has no use for the type of a computed field either.
        "ComputedValue[Unused]",
    ],
)
def test_comparing_an_alias_ignores_what_the_schema_ignores(definition: str) -> None:
    if sys.version_info < (3, 12):
        pytest.skip("requires python 3.12 or higher")

    namespace: dict[str, Any] = {"Annotated": Annotated, "ComputedValue": ComputedValue}
    exec(f"type Unused = MissingType; type Wrapped[T] = {definition}", namespace)
    base = make_dataclass("Base", [("value", namespace["Wrapped"][int])])
    result = python_type_to_typescript_schema(make_dataclass("Child", [("value", int)], bases=(base,)))
    assert result.errors == []
    assert "    value: number;\n" in result.typescript_schema_str


def test_shared_key_aliases_are_resolved_once(monkeypatch: pytest.MonkeyPatch) -> None:
    # Each alias refers to both aliases of the layer below, so the number of paths doubles per layer.
    make_alias = cast(Any, TypeAliasType)
    first, second = make_alias("First0", Literal["small"]), make_alias("Second0", Literal["large"])
    for layer in range(1, 13):
        first, second = make_alias(f"First{layer}", first | second), make_alias(f"Second{layer}", first | second)
    calls = 0

    def counted_get_origin(type_hint: Any) -> Any:
        nonlocal calls
        calls += 1
        return get_origin(type_hint)

    monkeypatch.setattr(python_type_to_ts_nodes, "get_origin", counted_get_origin)
    target = TypedDict("target", {"counts": dict[first, int]})  # type: ignore
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert "    counts: globalThis.Partial<Record<First12, number>>;\n" in result.typescript_schema_str
    assert 0 < calls < 1000


@dataclass
class Partial:
    value: int


class ClassNamedPartial(TypedDict):
    partial: Partial
    counts: dict[Literal["small"], int]


NamedPartial = TypeVar("Partial")  # type: ignore


@dataclass
class ParameterNamedPartial(Generic[NamedPartial]):
    item: NamedPartial
    counts: dict[Literal["small"], int]


@dataclass
class NarrowValues:
    counts: dict[Literal["small", "large"], Literal[1]]


@dataclass
class WideValues:
    counts: dict[Literal["small", "large"], int]


@dataclass
class NarrowWins(NarrowValues, WideValues):  # type: ignore
    pass


@dataclass
class WideWins(WideValues, NarrowValues):  # type: ignore
    pass


@dataclass
class ReorderedKeys:
    counts: dict[Literal["large", "small"], Literal[1]]


@dataclass
class AliasKeys:
    counts: dict[Size, int]


@dataclass
class FewerKeys:
    counts: dict[Literal["small"], int]


@dataclass
class OtherKeysOnly:
    counts: dict[Literal["medium"], int]


@dataclass
class ReorderedWins(ReorderedKeys, WideValues):  # type: ignore
    pass


@dataclass
class AliasWins(AliasKeys, WideValues):
    pass


@dataclass
class FewerWins(FewerKeys, WideValues):  # type: ignore
    pass


@dataclass
class MoreWins(WideValues, FewerKeys):  # type: ignore
    pass


@dataclass
class DisjointWins(OtherKeysOnly, WideValues):  # type: ignore
    pass


@dataclass
class GenericAliasKeys:
    counts: dict[Either[Either[Literal["large"]]], int]


@dataclass
class LargeKey:
    counts: dict[Literal["large"], int]


@dataclass
class FiniteNestedAliasKeys:
    counts: dict[Same[Sizes[int]], int]


@dataclass
class SomeOtherKeys:
    counts: dict[Literal["small", "medium"], int]


@dataclass
class TextKeys:
    counts: dict[str, int]


@dataclass
class NumberKeys:
    counts: dict[int, int]


@dataclass
class GenericAliasWins(GenericAliasKeys, LargeKey):  # type: ignore
    pass


@dataclass
class FiniteNestedAliasWins(FiniteNestedAliasKeys, WideValues):
    pass


@dataclass
class SomeOtherWins(SomeOtherKeys, WideValues):  # type: ignore
    pass


@dataclass
class LiteralKeysWin(WideValues, TextKeys):  # type: ignore
    pass


@dataclass
class TextKeysWin(TextKeys, WideValues):  # type: ignore
    pass


@dataclass
class RedeclaredFewerKeys(WideValues):
    counts: dict[Literal["small"], int]  # type: ignore


Maybe = TypeAliasType("Maybe", T | None, type_params=(T,))


@dataclass
class OptionalValue:
    value: int | None


@dataclass
class RedeclaredThroughAlias(OptionalValue):
    value: Maybe[Same[int]]


@dataclass
class AliasedOptionalValue:
    value: Maybe[int]


@dataclass
class RedeclaredWithoutAlias(AliasedOptionalValue):
    value: int | None


class OptionalStock(TypedDict):
    counts: NotRequired[dict[Literal["small", "large"], int]]


class OptionalFewerKeysStock(OptionalStock):
    counts: NotRequired[dict[Literal["small"], int]]  # type: ignore


COMPATIBLE: list[type[Any]] = [
    OptionalFewerKeysStock,
    RedeclaredThroughAlias,
    RedeclaredWithoutAlias,
    NarrowWins,
    ReorderedWins,
    AliasWins,
    FewerWins,
    MoreWins,
    GenericAliasWins,
    FiniteNestedAliasWins,
    SomeOtherWins,
    LiteralKeysWin,
    TextKeysWin,
    RedeclaredFewerKeys,
]


@pytest.mark.parametrize("target", COMPATIBLE)
def test_compatible_inherited_dictionaries_are_not_projected(target: type[Any]) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert "Omit<" not in result.typescript_schema_str


@dataclass
class RedeclaredOtherKeys(OtherKeysOnly):
    counts: dict[Literal["small"], int]  # type: ignore


@dataclass
class NestedOtherKeys:
    counts: list[dict[Literal["medium"], int]] | None


@dataclass
class RedeclaredNestedOtherKeys(NestedOtherKeys):
    counts: list[dict[Literal["small"], int]] | None  # type: ignore


@dataclass
class RedeclaredOtherType(WideValues):
    counts: str  # type: ignore


@dataclass
class RedeclaredWithDefault(WideValues):
    counts: dict[Literal["small", "large"], int] = field(default_factory=dict)


@dataclass
class DigitKey:
    counts: dict[Literal["1"], int]


@dataclass
class DigitKeyOverNumbers(DigitKey, NumberKeys):  # type: ignore
    pass


@dataclass
class BareInitVariable:
    counts: InitVar  # type: ignore


@dataclass
class RedeclaredInitVariable(BareInitVariable):
    counts: int  # type: ignore


class OtherStock(TypedDict):
    counts: dict[Literal["medium"], int]


class RedeclaredStock(Stock):
    counts: dict[Literal["medium"], int]  # type: ignore


class OtherStockWins(Stock, OtherStock):  # type: ignore
    pass


class RedeclaredReadOnlyStock(Stock):
    counts: ReadOnly[dict[Literal["medium"], int]]  # type: ignore


class RedeclaredOptionalStock(Stock):
    counts: NotRequired[dict[Literal["small", "large"], int]]  # type: ignore


INCOMPATIBLE: list[tuple[type[Any], str]] = [
    (RedeclaredStock, 'RedeclaredStock extends Omit<Stock, "counts">'),
    (OtherStockWins, 'OtherStockWins extends Omit<Stock, "counts">, OtherStock'),
    (RedeclaredReadOnlyStock, 'RedeclaredReadOnlyStock extends Omit<Stock, "counts">'),
    (RedeclaredOptionalStock, 'RedeclaredOptionalStock extends Omit<Stock, "counts">'),
    (DigitKeyOverNumbers, 'DigitKeyOverNumbers extends DigitKey, Omit<NumberKeys, "counts">'),
    (RedeclaredWithDefault, 'RedeclaredWithDefault extends Omit<WideValues, "counts">'),
    (RedeclaredInitVariable, 'RedeclaredInitVariable extends Omit<BareInitVariable, "counts">'),
    (WideWins, 'WideWins extends WideValues, Omit<NarrowValues, "counts">'),
    (DisjointWins, 'DisjointWins extends OtherKeysOnly, Omit<WideValues, "counts">'),
    (RedeclaredOtherKeys, 'RedeclaredOtherKeys extends Omit<OtherKeysOnly, "counts">'),
    (RedeclaredNestedOtherKeys, 'RedeclaredNestedOtherKeys extends Omit<NestedOtherKeys, "counts">'),
    (RedeclaredOtherType, 'RedeclaredOtherType extends Omit<WideValues, "counts">'),
]


@pytest.mark.parametrize(("target", "expected"), INCOMPATIBLE)
def test_incompatible_inherited_dictionaries_are_projected(target: type[Any], expected: str) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert f"interface {expected} {{\n" in result.typescript_schema_str


_TSC = Path(__file__).parents[1] / "node_modules" / "typescript" / "bin" / "tsc"


def compile_strictly(source: str, tmp_path: Path) -> None:
    node = shutil.which("node")
    if node is None or not _TSC.exists():
        pytest.skip("TypeScript is not installed; run `npm ci` in the python directory.")
    schema = tmp_path / "schema.ts"
    schema.write_text(source, encoding="utf-8")
    completed = subprocess.run(
        [node, str(_TSC), "--strict", "--noEmit", str(schema)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr


@pytest.mark.parametrize(
    "target",
    [
        *(target for target, _ in STOCKS),
        ClassNamedPartial,
        ParameterNamedPartial,
        *COMPATIBLE,
        *(target for target, _ in INCOMPATIBLE),
    ],
)
def test_literal_key_schema_compiles(target: type[Any], tmp_path: Path) -> None:
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    # In a module, a type named `Partial` hides the built-in one instead of clashing with it.
    compile_strictly("export {};\n" + result.typescript_schema_str, tmp_path)


def check_inputs(target: type[Any], accepted: list[Any], rejected: list[Any], tmp_path: Path) -> str:
    """Check that the validator and TypeScript agree on these inputs, and return the schema."""
    result = python_type_to_typescript_schema(target)
    assert result.errors == []

    validator = TypeChatValidator(target)
    for value in accepted:
        assert isinstance(validator.validate_object(value), Success), value
    for value in rejected:
        assert isinstance(validator.validate_object(value), Failure), value

    lines = ["export {};", result.typescript_schema_str]
    names = iter(range(len(accepted) + len(rejected)))
    lines += [f"const input{next(names)}: {target.__name__} = {json.dumps(value)};" for value in accepted]
    for value in rejected:
        lines += ["// @ts-expect-error", f"const input{next(names)}: {target.__name__} = {json.dumps(value)};"]
    compile_strictly("\n".join(lines), tmp_path)
    return result.typescript_schema_str


def test_string_enum_keys_use_serialized_values(tmp_path: Path) -> None:
    class Status(Enum):
        PENDING = "in progress"
        ALIAS = "in progress"
        COMPLETE = 'marked "done"'

    @dataclass
    class Summary:
        counts: dict[Status, int]

    text = check_inputs(
        Summary,
        [{"counts": {}}, {"counts": {"in progress": 1}}, {"counts": {'marked "done"': 2}}],
        [{"counts": {"PENDING": 1}}, {"counts": {"other": 1}}],
        tmp_path,
    )
    assert "counts: globalThis.Partial<Record<Status, number>>" in text
    result = TypeChatValidator(Summary).validate_object({"counts": {"in progress": 1}})
    assert isinstance(result, Success)
    assert result.value.counts == {Status.PENDING: 1}


def test_enum_named_record_does_not_hide_dictionary_utility(tmp_path: Path) -> None:
    class Record(Enum):
        OPEN = "open"

    @dataclass
    class Inventory:
        entries: dict[str, Record]

    text = check_inputs(Inventory, [{"entries": {"first": "open"}}], [{"entries": {"first": "OPEN"}}], tmp_path)
    assert "entries: globalThis.Record<string, Record>" in text


def test_generic_record_and_dictionary_have_different_shapes(tmp_path: Path) -> None:
    K = TypeVar("K")
    V = TypeVar("V")

    class Record(TypedDict, Generic[K, V]):
        key: K
        value: V

    @dataclass
    class Base:
        counts: Record[str, int]

    @dataclass
    class Summary(Base):
        counts: dict[str, int]  # type: ignore
        sample: Record[str, int]
        sizes: dict[Literal["small", "large"], int]

    pair = {"key": "red", "value": 3}
    data = {"counts": {"red": 3}, "sample": pair, "sizes": {"small": 1}}
    check_inputs(
        Summary,
        [data, {**data, "sizes": {}}],
        [{**data, "counts": pair}, {**data, "sample": {"red": 3}}, {**data, "sizes": {"other": 1}}],
        tmp_path,
    )


def test_array_named_in_a_union_is_not_the_array_utility(tmp_path: Path) -> None:
    class Array(TypedDict):
        id: int

    class Rows(TypedDict):
        items: list[Array | int]

    check_inputs(Rows, [{"items": [1, {"id": 2}]}], [{"items": [{"id": "other"}]}], tmp_path)


def test_builtin_names_hidden_only_inside_generic_declarations(tmp_path: Path) -> None:
    Record = TypeVar("Record")
    Array = TypeVar("Array")

    class Row(TypedDict, Generic[Record]):
        values: dict[str, Record]

    Words = TypeAliasType("Words", tuple[Array | str, ...], type_params=(Array,))

    class Batch(TypedDict):
        row: Row[int]
        words: Words[int]
        mapping: dict[str, int]
        choices: list[int | str]

    data = {"row": {"values": {"a": 2}}, "words": [2, "a"], "mapping": {}, "choices": []}
    schema = check_inputs(Batch, [data], [{**data, "words": [{}]}, {**data, "row": {"values": {"a": "bad"}}}], tmp_path)
    assert "mapping: Record<string, number>;" in schema
    assert "choices: Array<number | string>;" in schema


@dataclass
class SelfBase:
    counts: dict[Literal["a"], int]
    child: Self | None = None
    children: list[Self] = field(default_factory=list)


@dataclass
class SelfChild(SelfBase):
    counts: dict[Literal["b"], int]  # type: ignore


@dataclass
class SelfGrandchild(SelfChild):
    pass


@dataclass
class SelfInitVariable:
    counts: dict[Literal["a"], int]
    child: InitVar[Self | None] = None


@dataclass
class SelfInitVariableChild(SelfInitVariable):
    counts: dict[Literal["b"], int]  # type: ignore


@dataclass
class QuotedSelfInitVariable:
    counts: dict[Literal["a"], int]
    child: InitVar["Self | None"] = None


@dataclass
class QuotedSelfInitVariableChild(QuotedSelfInitVariable):
    counts: dict[Literal["b"], int]  # type: ignore


@dataclass
class PartlyQuotedSelfInitVariable:
    counts: dict[Literal["a"], int]
    child: InitVar[Optional["Self"]] = None


@dataclass
class PartlyQuotedSelfInitVariableChild(PartlyQuotedSelfInitVariable):
    counts: dict[Literal["b"], int]  # type: ignore


@dataclass
class RedeclaredQuotedSelfInitVariable(QuotedSelfInitVariable):
    counts: dict[Literal["b"], int]  # type: ignore
    child: InitVar["Self | None"] = None


@dataclass
class QuotedSelfField:
    counts: dict[Literal["a"], int]
    child: "Self | None" = None


@dataclass
class QuotedSelfFieldChild(QuotedSelfField):
    counts: dict[Literal["b"], int]  # type: ignore


SelfRef = NewType("SelfRef", Self)  # type: ignore
NestedSelfRef = NewType("NestedSelfRef", SelfRef)


@dataclass
class WrappedSelfBase:
    counts: dict[Literal["a"], int]
    child: SelfRef | None = None


@dataclass
class WrappedSelfChild(WrappedSelfBase):
    counts: dict[Literal["b"], int]  # type: ignore


class WrappedSelfTypedDict(TypedDict):
    counts: dict[Literal["a"], int]
    child: NotRequired[NestedSelfRef | None]


class WrappedSelfTypedDictChild(WrappedSelfTypedDict):
    counts: dict[Literal["b"], int]  # type: ignore


class SelfTypedDict(TypedDict):
    counts: dict[Literal["a"], int]
    child: NotRequired[Annotated[Self | None, "The next one"]]


class SelfTypedDictChild(SelfTypedDict):
    counts: dict[Literal["b"], int]  # type: ignore


class SelfTypedDictGrandchild(SelfTypedDictChild):
    pass


class SelfOtherTypedDict(TypedDict):
    counts: dict[Literal["b"], int]
    child: NotRequired[Annotated[Self | None, "The next one"]]


class SelfTwoTypedDicts(SelfTypedDict, SelfOtherTypedDict):  # type: ignore
    pass


@pytest.mark.parametrize(
    ("target", "expected"),
    [
        (SelfChild, 'extends Omit<SelfBase, "counts" | "child" | "children"> {'),
        (SelfGrandchild, "interface SelfGrandchild extends SelfChild {"),
        (SelfInitVariableChild, 'extends Omit<SelfInitVariable, "counts" | "child"> {'),
        (QuotedSelfInitVariableChild, 'extends Omit<QuotedSelfInitVariable, "counts" | "child"> {'),
        (PartlyQuotedSelfInitVariableChild, 'extends Omit<PartlyQuotedSelfInitVariable, "counts" | "child"> {'),
        (RedeclaredQuotedSelfInitVariable, 'extends Omit<QuotedSelfInitVariable, "child" | "counts"> {'),
        (QuotedSelfFieldChild, 'extends Omit<QuotedSelfField, "counts" | "child"> {'),
        (WrappedSelfChild, 'extends Omit<WrappedSelfBase, "counts" | "child"> {'),
        (WrappedSelfTypedDictChild, 'extends Omit<WrappedSelfTypedDict, "counts" | "child"> {'),
        (SelfTypedDictChild, 'extends Omit<SelfTypedDict, "counts" | "child"> {'),
        (SelfTypedDictGrandchild, "interface SelfTypedDictGrandchild extends SelfTypedDictChild {"),
        (SelfTwoTypedDicts, 'extends Omit<SelfTypedDict, "counts" | "child">, SelfOtherTypedDict {'),
    ],
)
def test_inherited_self_follows_the_redeclared_keys(target: type[Any], expected: str, tmp_path: Path) -> None:
    new, old = {"counts": {"b": 1}}, {"counts": {"a": 1}}
    schema = check_inputs(target, [new, {**new, "child": new}, {**new, "child": None}], [old, {**new, "child": old}], tmp_path)
    assert expected in schema


@dataclass
class GenericSelfInitVariable(Generic[T]):
    counts: dict[Literal["a"], int]
    child: InitVar[tuple[Self, T] | None] = None


@dataclass
class GenericSelfInitVariableChild(GenericSelfInitVariable[int]):
    counts: dict[Literal["b"], int]  # type: ignore


@dataclass
class ListSelfInitVariable(GenericSelfInitVariable[list[T]], Generic[T]):
    pass


@dataclass
class ListSelfInitVariableChild(ListSelfInitVariable[int]):
    counts: dict[Literal["b"], int]  # type: ignore


@pytest.mark.parametrize(
    ("target", "expected", "item"),
    [
        (GenericSelfInitVariableChild, "child?: [this, number] | null;", 1),
        (ListSelfInitVariableChild, "child?: [this, number[]] | null;", [1]),
    ],
)
def test_inherited_self_keeps_the_type_arguments_of_its_base(
    target: type[Any], expected: str, item: Any, tmp_path: Path
) -> None:
    new, old = {"counts": {"b": 1}}, {"counts": {"a": 1}}
    schema = check_inputs(target, [new, {**new, "child": [new, item]}], [old, {**new, "child": [old, item]}], tmp_path)
    assert expected in schema.split("}")[0]


def test_redeclared_self_keeps_its_comment() -> None:
    schema = python_type_to_typescript_schema(SelfTypedDictChild).typescript_schema_str
    assert schema.count("    // The next one\n    child?: this | null;\n") == 2


@dataclass
class Root(Generic[T]):
    counts: dict[T, int]


@dataclass
class LeftRoot(Root[Literal["a"]]):
    pass


@dataclass
class RightRoot(Root[Literal["b"]]):
    pass


@dataclass
class SameRoot(Root[Literal["a"]]):
    pass


@dataclass
class ForwardedRoot(Root[T], Generic[T]):
    pass


@dataclass
class LeftAndRight(LeftRoot, RightRoot):  # type: ignore
    pass


@dataclass
class ForwardedAndRight(ForwardedRoot[Literal["a"]], RightRoot):  # type: ignore
    pass


@dataclass
class LeftAndSame(LeftRoot, SameRoot):
    pass


@pytest.mark.parametrize(
    ("target", "expected"),
    [
        (LeftAndRight, 'interface LeftAndRight extends LeftRoot, Omit<RightRoot, "counts"> {'),
        (ForwardedAndRight, 'interface ForwardedAndRight extends ForwardedRoot<"a">, Omit<RightRoot, "counts"> {'),
        (LeftAndSame, "interface LeftAndSame extends LeftRoot, SameRoot {"),
    ],
)
def test_shared_generic_field_uses_the_arguments_of_each_base(target: type[Any], expected: str, tmp_path: Path) -> None:
    # Pydantic doesn't bind the `T` of a standard dataclass that is inherited as `Root[...]`,
    # so only the schema knows that the other keys are not allowed.
    schema = check_inputs(target, [{"counts": {"a": 1}}, {"counts": {}}], [{}], tmp_path)
    assert expected + '\n    counts: globalThis.Partial<Record<"a", number>>;\n' in schema


@dataclass
class Box(Generic[T]):
    item: T


@dataclass
class TextBox:
    box: Box[str]


@dataclass
class NestedTextBox:
    box: list[Box[Box[str]]]


class TextBoxDict(TypedDict):
    box: Box[str]


# A class with this name can't be used together with an `Omit`.
NarrowBox: Any = make_dataclass("Omit", [("box", Box[Literal["a"]])], bases=(TextBox,))
NarrowNestedBox: Any = make_dataclass("Omit", [("box", list[Box[Box[Literal["a"]]]])], bases=(NestedTextBox,))


class NarrowBoxDict(TextBoxDict):
    box: Box[Literal["a"]]  # type: ignore


@pytest.mark.parametrize(
    ("target", "accepted", "rejected"),
    [
        (NarrowBox, {"item": "a"}, {"item": "b"}),
        (NarrowNestedBox, [{"item": {"item": "a"}}], [{"item": {"item": "b"}}]),
        (NarrowBoxDict, {"item": "a"}, {"item": "b"}),
    ],
)
def test_narrower_type_arguments_are_not_projected(target: type[Any], accepted: Any, rejected: Any, tmp_path: Path) -> None:
    schema = check_inputs(target, [{"box": accepted}], [{"box": rejected}], tmp_path)
    assert "Omit<" not in schema


class ParameterKeys(TypedDict, Generic[T]):
    counts: dict[T, int]


class SmallKeys(TypedDict):
    counts: dict[Literal["small"], int]


class SmallParameterKeys(ParameterKeys[Literal["small"]]):
    pass


class ParameterAndLiteralKeys(ParameterKeys[Literal["small"]], SmallKeys):
    pass


class InheritedParameterAndLiteralKeys(SmallParameterKeys, SmallKeys):
    pass


class ParameterAndLiteralKeysAgain(ParameterAndLiteralKeys, SmallKeys):
    pass


@pytest.mark.parametrize(
    ("target", "declared"),
    [
        (ParameterAndLiteralKeys, True),
        (InheritedParameterAndLiteralKeys, True),
        # Here both bases write the property in the same way.
        (ParameterAndLiteralKeysAgain, False),
    ],
)
def test_typed_dict_bases_that_write_a_key_differently(target: type[Any], declared: bool, tmp_path: Path) -> None:
    accepted: list[Any] = [{"counts": {}}, {"counts": {"small": 1}}]
    schema = check_inputs(target, accepted, [{"counts": {"medium": 1}}], tmp_path)
    assert ("counts" in schema.split("}")[0]) == declared
    assert "Omit<" not in schema


@dataclass
class ListsByParameter(Generic[T]):
    counts: dict[T, list[T]]


@dataclass
class ListsByLiteral(ListsByParameter[Literal["small"]]):
    pass


def test_list_of_a_literal_type_argument(tmp_path: Path) -> None:
    check_inputs(ListsByLiteral, [{"counts": {"small": ["small"]}}], [{"counts": {"small": "small"}}], tmp_path)


SmallOf = TypeAliasType("SmallOf", Literal["small"], type_params=(T,))


@pytest.mark.parametrize("arguments", [(), (int, bool)])
def test_wrong_number_of_dict_arguments_is_reported(arguments: tuple[object, ...]) -> None:
    annotation = cast(Any, dict)[(SmallOf, *arguments)]
    result = python_type_to_typescript_schema(make_dataclass("Target", [("counts", annotation)]))
    assert result.errors == [f"Expected '2' type arguments for '{annotation}'."]


MethodName = Literal["small", "toString", "constructor"]


class MethodKeys(TypedDict):
    counts: dict[MethodName, int | None]


@dataclass
class ParameterKeysClass(Generic[T]):
    counts: dict[T, int]


@dataclass
class MethodKeysClass(ParameterKeysClass[MethodName]):
    pass


@dataclass
class AliasedMethodKeys:
    counts: Counts[MethodName]


@dataclass
class RedeclaredMethodKeys(AliasedMethodKeys):
    counts: dict[MethodName, int]


class ParameterAndMethodKeys(ParameterKeys[MethodName], TypedDict):
    counts: dict[Literal["small", "toString"], int]  # type: ignore


class MethodParameterKeys(ParameterKeys[Literal["small", "toString"]]):
    pass


class TwoMethodKeys(TypedDict):
    counts: dict[Literal["small", "toString"], int]


class InheritedParameterAndMethodKeys(MethodParameterKeys, TwoMethodKeys):
    pass


@pytest.mark.parametrize(
    "target", [MethodKeys, MethodKeysClass, RedeclaredMethodKeys, ParameterAndMethodKeys, InheritedParameterAndMethodKeys]
)
def test_keys_named_like_methods_can_be_left_out(target: type[Any], tmp_path: Path) -> None:
    accepted: list[Any] = [{}, {"small": 1}, {"toString": 1}, {"small": 1, "toString": 2}]
    rejected: list[Any] = [{"toString": "a"}, {"small": 1, "toString": "a"}]
    check_inputs(target, [{"counts": counts} for counts in accepted], [{"counts": counts} for counts in rejected], tmp_path)


def test_other_values_of_keys_named_like_methods() -> None:
    target = TypedDict("target", {"counts": dict[Literal["toString"], Any]})
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert '    counts: globalThis.Partial<Record<"toString", any>>;\n' in result.typescript_schema_str


@dataclass
class IntegerKeysClass(ParameterKeysClass[int]):
    pass


def test_number_keys_can_replace_string_keys(tmp_path: Path) -> None:
    assert "Omit<" not in check_inputs(IntegerKeysClass, [{"counts": {}}, {"counts": {"1": 2}}], [{}], tmp_path)


@dataclass
class ForwardedBox(Box[T], Generic[T]):
    pass


@dataclass
class ForwardedTextBox(Box[str]):
    pass


def test_shared_field_with_the_same_arguments_is_not_projected(tmp_path: Path) -> None:
    target = make_dataclass("Omit", [], bases=(ForwardedTextBox, ForwardedBox[str]))
    assert "Omit<" not in check_inputs(target, [{"item": "a"}], [{}], tmp_path)


@dataclass
class ComputedNumber:
    value: ComputedValue[int]


@dataclass
class NamedComputedValue(ComputedValue[int]):
    name: str


def test_type_arguments_that_the_schema_leaves_out_are_not_compared(tmp_path: Path) -> None:
    target = make_dataclass("Omit", [("value", NamedComputedValue)], bases=(ComputedNumber,))
    schema = check_inputs(target, [{"value": {"value": 1, "name": "a"}}], [{"value": {"value": 1}}], tmp_path)
    assert "Omit<" not in schema


@dataclass
class NumberBox(TextBox):
    box: Box[int]  # type: ignore


def test_other_type_arguments_are_projected(tmp_path: Path) -> None:
    schema = check_inputs(NumberBox, [{"box": {"item": 1}}], [{"box": {"item": "a"}}], tmp_path)
    assert 'interface NumberBox extends Omit<TextBox, "box"> {' in schema


@dataclass
class RequiredInteger:
    value: int


@dataclass
class DefaultedInteger(RequiredInteger):
    value: int = 1


@dataclass
class IntegerNode:
    node: RequiredInteger


@dataclass
class DefaultedNode(IntegerNode):
    node: DefaultedInteger  # type: ignore


def test_nested_override_with_a_default_is_projected(tmp_path: Path) -> None:
    schema = check_inputs(DefaultedNode, [{"node": {}}, {"node": {"value": 2}}], [{}, {"node": {"value": "a"}}], tmp_path)
    assert 'interface DefaultedNode extends Omit<IntegerNode, "node"> {' in schema


@pytest.mark.parametrize(
    ("source", "version", "expected", "nested"),
    [
        pytest.param(
            """
type K = Literal["a"]
Allowed = K
class Bag[K](TypedDict):
    data: dict[Allowed, K]
class Target(TypedDict):
    value: Bag[int]
""",
            (3, 12),
            'data: globalThis.Partial<Record<"a", K>>;',
            True,
            id="hidden",
        ),
        pytest.param(
            # The field is only inherited here, but the interface declares it again.
            """
type K = Literal["a"]
Allowed = K
@dataclass
class Base:
    data: dict[Allowed, int]
@dataclass
class Bag[K](Base):
    item: K | None = None
@dataclass
class Target:
    value: Bag[int]
""",
            (3, 12),
            '    item?: K | null;',
            True,
            id="hidden in a subclass",
        ),
        pytest.param(
            """
type K = Literal["a"]
Id = NewType("Id", K)
type Bag[K] = dict[Id, K]
class Target(TypedDict):
    data: Bag[int]
""",
            (3, 12),
            'type Bag<K> = globalThis.Partial<Record<"a", K>>',
            False,
            id="hidden in an alias",
        ),
        pytest.param(
            """
type K = Literal["a"]
Allowed = K
type Wrapped[K] = Allowed
class Target(TypedDict):
    data: dict[Wrapped[int], int]
""",
            (3, 12),
            'data: globalThis.Partial<Record<"a", number>>;',
            False,
            id="hidden in the key",
        ),
        pytest.param(
            """
type Identity[Identity] = Identity
type Keys[T] = Identity[T] | Literal["b"]
@dataclass
class Base:
    data: dict[Keys[Literal["a"]], int]
@dataclass
class Target(Base):
    data: dict[Literal["a"], int]
""",
            (3, 12),
            "interface Target extends Base {",
            False,
            id="a parameter shadowing the alias is not recursion",
        ),
        pytest.param(
            """
type Key[T = str] = Annotated[Literal["a"], T]
class Target(TypedDict):
    data: dict[Key, int]
""",
            (3, 13),
            'data: globalThis.Partial<Record<"a", number>>;',
            False,
            id="no arguments",
        ),
        pytest.param(
            """
type Key[T = str] = Annotated[Literal["a"], T]
type Outer = Key
class Target(TypedDict):
    data: dict[Outer, int]
""",
            (3, 13),
            'data: globalThis.Partial<Record<"a", number>>;',
            False,
            id="no arguments in an alias",
        ),
        pytest.param(
            """
type Key[T = Literal["a"]] = T
class Target(TypedDict):
    data: dict[Key, int]
""",
            (3, 13),
            'data: globalThis.Partial<Record<"a", number>>;',
            False,
            id="default argument",
        ),
        # `Missing` stands for a name that is only imported for type checking.
        pytest.param(
            """
type Key[T = Missing] = Annotated[Literal["a"], T]
class Target(TypedDict):
    data: dict[Key, int]
""",
            (3, 13),
            'data: globalThis.Partial<Record<"a", number>>;',
            False,
            id="default argument in metadata",
        ),
        pytest.param(
            """
type Key[T = Missing] = Annotated[Literal["a"], T]
type Outer[T = Missing] = Key[T] | Key
class Target(TypedDict):
    data: dict[Outer, int]
""",
            (3, 13),
            'data: globalThis.Partial<Record<"a", number>>;',
            False,
            id="default argument passed on to metadata",
        ),
        pytest.param(
            """
type Key[S = Missing, T = Literal["a"], U = T] = Annotated[U, S]
class Target(TypedDict):
    data: dict[Key, int]
""",
            (3, 13),
            'data: globalThis.Partial<Record<"a", number>>;',
            False,
            id="default argument that uses another one",
        ),
        pytest.param(
            """
type K = Literal["a"]
class Bag[T](TypedDict):
    data: dict[K, T]
class Target(TypedDict):
    value: Bag[int]
""",
            (3, 12),
            'data: globalThis.Partial<Record<K, T>>;',
            True,
            id="not hidden",
        ),
    ],
)
def test_key_alias_that_has_no_usable_name(
    source: str, version: tuple[int, int], expected: str, nested: bool, tmp_path: Path
) -> None:
    if sys.version_info < version:
        pytest.skip(f"requires python {version[0]}.{version[1]} or higher")

    namespace: dict[str, Any] = {
        "__name__": "alias_keys", "Annotated": Annotated, "Literal": Literal, "NewType": NewType,
        "TypedDict": TypedDict, "dataclass": dataclass,
    }
    exec(source, namespace)
    accepted: list[Any] = [{"data": {"a": 1}}, {"data": {}}]
    rejected: list[Any] = [{"data": {"b": 1}}]
    if nested:
        accepted, rejected = ([{"value": value} for value in values] for values in (accepted, rejected))
    assert expected in check_inputs(namespace["Target"], accepted, rejected, tmp_path)


def test_recursive_default_is_not_a_literal_key() -> None:
    if sys.version_info < (3, 13):
        pytest.skip("requires python 3.13 or higher")

    namespace: dict[str, Any] = {"__name__": "alias_keys", "TypedDict": TypedDict, "Literal": Literal}
    exec('type Key[T = Key] = Literal["small"] | T\nclass Target(TypedDict):\n    data: dict[Key, int]', namespace)
    result = python_type_to_typescript_schema(namespace["Target"])
    assert result.errors == []
    assert "    data: Record<string, number>;\n" in result.typescript_schema_str


def test_unknown_default_that_the_keys_need_is_reported() -> None:
    if sys.version_info < (3, 13):
        pytest.skip("requires python 3.13 or higher")

    namespace: dict[str, Any] = {"__name__": "alias_keys", "TypedDict": TypedDict}
    exec("type Key[T = Missing] = T\nclass Target(TypedDict):\n    data: dict[Key, int]", namespace)
    result = python_type_to_typescript_schema(namespace["Target"])
    assert result.errors == ["Cannot resolve 'Missing', which the keys of 'dict[Key, int]' depend on."]


def test_same_named_generics_with_different_arity_report_the_conflict() -> None:
    namespace: dict[str, Any] = {"__name__": "alias_keys", "dataclass": dataclass, "Generic": Generic, "TypeVar": TypeVar}
    exec(
        """
T = TypeVar('T')
U = TypeVar('U')
@dataclass
class Box(Generic[T]):
    pass
@dataclass
class Base:
    value: Box[int]
@dataclass
class Box(Generic[T, U]):
    pass
@dataclass
class Child(Base):
    value: Box[int, str]
""",
        namespace,
    )
    result = python_type_to_typescript_schema(namespace["Child"])
    assert any("Box" in error for error in result.errors)
