from collections.abc import Mapping, MutableMapping
from dataclasses import InitVar, dataclass, field, make_dataclass
from enum import Enum
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Annotated, Any, Generic, Literal, NewType, TypeVar, cast

import pytest
from typing_extensions import NotRequired, ReadOnly, TypeAliasType, TypedDict, get_origin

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
    node = shutil.which("node")
    if node is None or not _TSC.exists():
        pytest.skip("TypeScript is not installed; run `npm ci` in the python directory.")
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = tmp_path / "schema.ts"
    # In a module, a type named `Partial` hides the built-in one instead of clashing with it.
    schema.write_text("export {};\n" + result.typescript_schema_str, encoding="utf-8")
    completed = subprocess.run(
        [node, str(_TSC), "--strict", "--noEmit", str(schema)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
